"""Offline preparation tests: source versions, bounded cancellation and conditional cache writes."""
import asyncio
import copy
from types import SimpleNamespace

import pytest

from services import presenter_narration as narration


CONFIG = SimpleNamespace(openai_endpoint="https://example.openai.azure.com", openai_chat_deployment="test")


class Store:
    def __init__(self):
        self.doc = {
            "id": "deck", "language": "en-US", "published": True, "live_demo": True,
            "slides": [
                {"index": 0, "notes": "Speaker notes", "body": "Visible body", "title": "Title"},
                {"index": 1, "notes": "  ", "body": "Body only", "title": "Heading"},
                {"index": 2, "notes": "", "body": "", "title": "Title only"},
                {"index": 3, "notes": "", "body": "", "title": ""},
            ],
        }
        self.version = 1
        self.saved = 0

    def read_doc(self, _id):
        return copy.deepcopy(self.doc), str(self.version)

    def write_doc(self, doc, etag):
        if etag != str(self.version):
            return False
        self.doc = copy.deepcopy(doc)
        self.version += 1
        self.saved += 1
        return True


class Translator:
    def __init__(self):
        self.chat = SimpleNamespace(completions=self)
        self.calls = []
        self.active = 0
        self.peak = 0
        self.block = None
        self.cancelled = 0
        self.output = None

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        pass

    async def create(self, **kwargs):
        self.calls.append(kwargs)
        self.active += 1
        self.peak = max(self.peak, self.active)
        try:
            if self.block:
                await self.block.wait()
            text = kwargs["messages"][1]["content"]
            content = self.output if self.output is not None else f"Translated {text}"
            return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=content), finish_reason="stop")])
        except asyncio.CancelledError:
            self.cancelled += 1
            raise
        finally:
            self.active -= 1


@pytest.fixture
def translator(monkeypatch):
    client = Translator()
    monkeypatch.setattr(narration, "async_client", lambda _config: client)
    return client


@pytest.mark.parametrize("language", ["fr-FR", "es-ES", "ar-SA"])
def test_translates_narration_fallbacks_without_changing_source(translator, language):
    store = Store()
    original = copy.deepcopy(store.doc["slides"])
    texts, cached = asyncio.run(narration.prepare_narration(store.doc, language, CONFIG, store))
    assert not cached
    assert texts == {"0": "Translated Speaker notes", "1": "Translated Body only",
                     "2": "Translated Title only", "3": ""}
    assert len(translator.calls) == 3
    assert all(narration.LANGUAGE_NAMES[language] in c["messages"][0]["content"] for c in translator.calls)
    assert [{k: v for k, v in s.items() if k != "translated_notes"} for s in store.doc["slides"]] == original
    assert store.doc["narration_cache"][f"presenter:{language}"]["source_hash"]


def test_demo_matches_title_body_fallback_and_does_not_publish_notes(translator):
    store = Store()
    original = copy.deepcopy(store.doc["slides"])
    texts, _ = asyncio.run(narration.prepare_narration(store.doc, "fr-FR", CONFIG, store, demo=True))
    assert texts["1"] == "Translated Heading. Body only"
    assert store.doc["slides"] == original


def test_unchanged_cache_reused_and_source_change_invalidated(translator):
    store = Store()
    async def run():
        await narration.prepare_narration(store.doc, "fr-FR", CONFIG, store)
        assert len(translator.calls) == 3
        _, cached = await narration.prepare_narration(store.doc, "fr-FR", CONFIG, store)
        assert cached and len(translator.calls) == 3 and store.saved == 1
        store.doc["slides"][0]["notes"] = "Changed notes"
        texts, cached = await narration.prepare_narration(store.doc, "fr-FR", CONFIG, store)
        assert not cached and texts["0"] == "Translated Changed notes"
        assert store.saved == 2
    asyncio.run(run())


def test_original_language_never_calls_provider(translator):
    store = Store()
    texts, cached = asyncio.run(narration.prepare_narration(store.doc, "en-US", CONFIG, store))
    assert cached and texts["0"] == "Speaker notes" and not translator.calls and store.saved == 0


def test_duplicate_requests_share_work_and_one_cancel_does_not_cancel_other(translator):
    store = Store()
    async def run():
        translator.block = asyncio.Event()
        first = asyncio.create_task(narration.prepare_narration(store.doc, "ar-SA", CONFIG, store))
        second = asyncio.create_task(narration.prepare_narration(store.doc, "ar-SA", CONFIG, store))
        while len(translator.calls) < 3:
            await asyncio.sleep(0)
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        assert translator.cancelled == 0
        translator.block.set()
        texts, _ = await second
        assert texts["0"] == "Translated Speaker notes"
        assert len(translator.calls) == 3 and translator.peak <= 3 and store.saved == 1
        assert not narration._jobs
    asyncio.run(run())


def test_last_visitor_stop_cancels_provider_requests_and_does_not_save(translator):
    store = Store()
    async def run():
        translator.block = asyncio.Event()
        job = asyncio.create_task(narration.prepare_narration(store.doc, "ar-SA", CONFIG, store))
        while len(translator.calls) < 3:
            await asyncio.sleep(0)
        job.cancel()
        with pytest.raises(asyncio.CancelledError):
            await job
        assert translator.active == 0 and translator.cancelled == 3
        assert store.saved == 0 and not narration._jobs
    asyncio.run(run())


def test_preparation_timeout_cancels_all_work(translator, monkeypatch):
    monkeypatch.setattr(narration, "PREPARATION_TIMEOUT", 0.02)
    store = Store()
    async def run():
        translator.block = asyncio.Event()
        with pytest.raises(narration.PreparationError, match="timed out"):
            await narration.prepare_narration(store.doc, "fr-FR", CONFIG, store)
        assert translator.active == 0 and translator.cancelled == 3 and not narration._jobs
    asyncio.run(run())


def test_conditional_write_preserves_concurrent_flags_and_other_language(translator):
    store = Store()
    write = store.write_doc
    attempts = []
    def conflict(doc, etag):
        attempts.append(etag)
        if len(attempts) == 1:
            store.doc["published"] = False
            store.doc["narration_cache"] = {"presenter:es-ES": {"source_hash": "unrelated", "texts": {}}}
            store.version += 1
            return False
        return write(doc, etag)
    store.write_doc = conflict
    asyncio.run(narration.prepare_narration(store.doc, "fr-FR", CONFIG, store))
    assert attempts == ["1", "2"]
    assert store.doc["published"] is False
    assert "presenter:es-ES" in store.doc["narration_cache"]
    assert "presenter:fr-FR" in store.doc["narration_cache"]


def test_changed_source_or_unpublished_demo_cannot_save(translator):
    for change in ("notes", "published"):
        store = Store()
        write = store.write_doc
        def conflict(doc, etag):
            if store.version == 1:
                if change == "notes":
                    store.doc["slides"][0]["notes"] = "New source"
                else:
                    store.doc["published"] = False
                store.version += 1
                return False
            return write(doc, etag)
        store.write_doc = conflict
        with pytest.raises(narration.PreparationError, match="changed|no longer"):
            asyncio.run(narration.prepare_narration(store.doc, "fr-FR", CONFIG, store, demo=True))
        assert store.saved == 0


def test_failed_cache_write_is_not_reported_as_success(translator):
    store = Store()
    store.write_doc = lambda *_: False
    with pytest.raises(narration.PreparationError, match="could not be saved"):
        asyncio.run(narration.prepare_narration(store.doc, "fr-FR", CONFIG, store))
    assert store.saved == 0


@pytest.mark.parametrize("text", ["", "x" * 2001])
def test_invalid_demo_output_fails_explicitly(translator, text):
    store = Store()
    translator.output = text
    with pytest.raises(narration.PreparationError, match="incomplete"):
        asyncio.run(narration.prepare_narration(store.doc, "ar-SA", CONFIG, store, demo=True))
    assert store.saved == 0


def test_unsupported_kurmanji_and_oversize_are_rejected_before_translation(translator):
    store = Store()
    with pytest.raises(narration.PreparationError, match="not supported"):
        asyncio.run(narration.prepare_narration(store.doc, "kmr", CONFIG, store, demo=True))
    store.doc["slides"][0]["notes"] = "x" * 2001
    with pytest.raises(narration.PreparationError, match="too long"):
        asyncio.run(narration.prepare_narration(store.doc, "fr-FR", CONFIG, store, demo=True))
    store.doc["slides"] = [{"index": i, "notes": "Short"} for i in range(41)]
    with pytest.raises(narration.PreparationError, match="too large"):
        asyncio.run(narration.prepare_narration(store.doc, "fr-FR", CONFIG, store, demo=True))
    assert not translator.calls


def test_public_stop_during_preparation_cancels_work(translator):
    store = Store()
    class Socket:
        closed = None
        async def close(self, *, code, reason):
            self.closed = code
        async def receive(self):
            while len(translator.calls) < 3:
                await asyncio.sleep(0)
            return {"type": "websocket.receive", "text": '{"type":"demo.finish"}'}
    async def run():
        translator.block = asyncio.Event()
        socket = Socket()
        result = await narration.prepare_demo_session(socket, store.doc, "fr-FR", CONFIG, store,
                                                      asyncio.get_running_loop().time() + 10)
        assert result is None and translator.cancelled == 3 and store.saved == 0
        assert socket.closed == 4001
    asyncio.run(run())
