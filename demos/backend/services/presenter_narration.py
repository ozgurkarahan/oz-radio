"""Bounded, source-versioned narration preparation. Never exposes a public translation API."""
from __future__ import annotations

import asyncio
import copy
import hashlib
import json
import logging
from dataclasses import dataclass
from contextlib import asynccontextmanager
from typing import Callable

from openai import AsyncAzureOpenAI
from azure.identity.aio import DefaultAzureCredential, get_bearer_token_provider

from services.translation import LANGUAGE_NAMES, SYSTEM_PROMPT, OPENAI_SCOPE
from services import demo_protocol as dp

log = logging.getLogger(__name__)
PRESENTER_LANGUAGES = ("en-US", "fr-FR", "es-ES", "ar-SA")
SUPPORTED_LANGUAGES = (*PRESENTER_LANGUAGES, "de-DE", "ja-JP", "zh-CN", "it-IT", "pt-BR", "ko-KR")
PREPARATION_TIMEOUT = 60
MAX_DEMO_SLIDES = 40
MAX_DEMO_CHARACTERS = 80_000
CACHE_VERSION = 1


class PreparationError(Exception):
    """Safe message that can be displayed without revealing deck content."""


def narration_text(slide: dict, *, demo: bool) -> str:
    def text(key: str) -> str:
        value = slide.get(key)
        return value.strip() if isinstance(value, str) else ""

    notes, title, body = text("notes"), text("title"), text("body")
    fallback = f"{title.rstrip('.')}. {body}" if demo and title and body and not body.startswith(title) else body or title
    result = notes or fallback
    return result


def _sources(deck: dict, demo: bool) -> dict[str, str]:
    return {str(s.get("index", i)): narration_text(s, demo=demo)
            for i, s in enumerate(deck.get("slides") or []) if isinstance(s, dict)}


def _fingerprint(deck: dict, demo: bool) -> str:
    raw = json.dumps([CACHE_VERSION, deck.get("language") or "en-US", _sources(deck, demo)],
                     ensure_ascii=False, sort_keys=True)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


@asynccontextmanager
async def async_client(config):
    options = dict(azure_endpoint=config.openai_endpoint, api_version="2024-08-01-preview",
                   timeout=15, max_retries=0)
    if config.use_managed_identity:
        async with DefaultAzureCredential() as credential:
            async with AsyncAzureOpenAI(**options, azure_ad_token_provider=get_bearer_token_provider(credential, OPENAI_SCOPE)) as client:
                yield client
    else:
        async with AsyncAzureOpenAI(**options, api_key=config.openai_key) as client:
            yield client


@dataclass
class _Job:
    task: asyncio.Task
    users: int = 0


_jobs: dict[tuple, _Job] = {}


def _cached_texts(deck, cache_key, fingerprint, sources):
    cached = (deck.get("narration_cache") or {}).get(cache_key)
    if isinstance(cached, dict) and cached.get("source_hash") == fingerprint:
        texts = cached.get("texts")
        if isinstance(texts, dict) and set(texts) == set(sources) and all(
            isinstance(v, str) and (v.strip() or not sources[k]) for k, v in texts.items()
        ):
            return texts
    return None


async def prepare_narration(deck: dict, language: str, config, store, *, demo: bool = False,
                            charge: Callable[[], None] | None = None) -> tuple[dict[str, str], bool]:
    if language not in SUPPORTED_LANGUAGES:
        raise PreparationError("This presentation language is not supported.")
    sources = _sources(deck, demo)
    if language == (deck.get("language") or "en-US"):
        return sources, True
    limit = MAX_DEMO_CHARACTERS if demo else 200_000
    if any(len(text) > (2000 if demo else 8000) for text in sources.values()):
        raise PreparationError("A slide's narration is too long for live translation.")
    if (demo and len(sources) > MAX_DEMO_SLIDES) or sum(map(len, sources.values())) > limit:
        raise PreparationError("This deck is too large for live translation.")
    fingerprint = _fingerprint(deck, demo)
    cache_key = f"{'demo' if demo else 'presenter'}:{language}"
    cached = _cached_texts(deck, cache_key, fingerprint, sources)
    if cached is not None:
        return cached, True

    key = (asyncio.get_running_loop(), deck["id"], cache_key, fingerprint)
    job = _jobs.get(key)
    if job is None:
        job = _Job(asyncio.create_task(_prepare(deck, language, config, store, demo, sources, cache_key, fingerprint, charge)))
        _jobs[key] = job
    job.users += 1
    try:
        return await asyncio.shield(job.task)
    finally:
        job.users -= 1
        if job.users == 0:
            if not job.task.done():
                job.task.cancel()
            await asyncio.gather(job.task, return_exceptions=True)
            _jobs.pop(key, None)


async def _prepare(deck, language, config, store, demo, sources, cache_key, fingerprint, charge):
    try:
        latest, _ = await asyncio.to_thread(store.read_doc, deck["id"])
    except Exception:
        log.exception("Cannot read narration cache for deck %s", deck["id"])
        raise PreparationError("Translation storage is temporarily unavailable.") from None
    if not latest or _fingerprint(latest, demo) != fingerprint:
        raise PreparationError("The deck changed while translating. Please start again.")
    if demo and (latest.get("published") is not True or latest.get("live_demo") is not True):
        raise PreparationError("This deck is no longer available for the live demo.")
    cached = _cached_texts(latest, cache_key, fingerprint, sources)
    if cached is not None:
        return cached, True
    if not config.openai_endpoint:
        raise PreparationError("Translation service is not configured.")
    if charge:
        charge()
    try:
        texts = await translate_narration_texts(sources, language, config, demo=demo)
        for _ in range(5):
            latest, etag = await asyncio.to_thread(store.read_doc, deck["id"])
            if not latest or _fingerprint(latest, demo) != fingerprint:
                raise PreparationError("The deck changed while translating. Please start again.")
            if demo and (latest.get("published") is not True or latest.get("live_demo") is not True):
                raise PreparationError("This deck is no longer available for the live demo.")
            updated = {k: copy.deepcopy(v) for k, v in latest.items() if not k.startswith("_")}
            updated.setdefault("narration_cache", {})[cache_key] = {"source_hash": fingerprint, "texts": texts}
            if not demo:
                for i, slide in enumerate(updated.get("slides") or []):
                    if isinstance(slide, dict):
                        text = texts.get(str(slide.get("index", i)))
                        if text:
                            slide.setdefault("translated_notes", {})[language] = text
            if await asyncio.to_thread(store.write_doc, updated, etag):
                return texts, False
        raise PreparationError("The translation could not be saved. Please try again.")
    except (PreparationError, asyncio.CancelledError):
        raise
    except TimeoutError:
        raise PreparationError("Translation timed out. Please try again.") from None
    except Exception:
        log.exception("Narration preparation failed for deck %s", deck["id"])
        raise PreparationError("The translation could not be prepared or saved. Please try again.") from None


async def translate_narration_texts(sources: dict[str, str], language: str, config, *, demo: bool = False):
    """Also used by local, in-memory Live uploads when Cosmos is not configured."""
    if language not in SUPPORTED_LANGUAGES:
        raise PreparationError("This presentation language is not supported.")
    if sum(map(len, sources.values())) > (MAX_DEMO_CHARACTERS if demo else 200_000):
        raise PreparationError("This deck is too large for live translation.")
    if any(len(text) > (2000 if demo else 8000) for text in sources.values()):
        raise PreparationError("A slide's narration is too long for live translation.")
    semaphore = asyncio.Semaphore(3)
    async with asyncio.timeout(PREPARATION_TIMEOUT), async_client(config) as client:
        async def translate(index, text):
            if not text:
                return index, ""
            async with semaphore:
                response = await client.chat.completions.create(
                    model=config.openai_chat_deployment,
                    messages=[
                        {"role": "system", "content": SYSTEM_PROMPT.format(language=LANGUAGE_NAMES[language])},
                        {"role": "user", "content": text},
                    ],
                    temperature=0.3, max_completion_tokens=4096,
                )
                choice = response.choices[0]
                value = (choice.message.content or "").strip()
                if choice.finish_reason != "stop" or not value or len(value) > (2000 if demo else 8000):
                    raise PreparationError("The translation was incomplete. Please try again.")
                return index, value
        tasks = [asyncio.create_task(translate(i, text)) for i, text in sources.items()]
        try:
            return dict(await asyncio.gather(*tasks))
        finally:
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)


async def prepare_demo_session(ws, deck, language, config, store, deadline):
    """Own the socket only during preparation; Stop/disconnect cancels bounded provider work."""
    task = asyncio.create_task(prepare_narration(deck, language, config, store, demo=True))
    receive = asyncio.create_task(ws.receive())
    try:
        async with asyncio.timeout(max(0, deadline - asyncio.get_running_loop().time())):
            while not task.done():
                done, _ = await asyncio.wait({task, receive}, return_when=asyncio.FIRST_COMPLETED)
                if receive in done:
                    message = receive.result()
                    if message["type"] == "websocket.disconnect":
                        return None
                    raw = message.get("text", "")
                    if not isinstance(raw, str) or len(raw) > 32768:
                        raise PreparationError("Invalid preparation request.")
                    try:
                        data = json.loads(raw)
                    except ValueError:
                        raise PreparationError("Invalid preparation request.") from None
                    if not isinstance(data, dict):
                        raise PreparationError("Invalid preparation request.")
                    if data.get("type") in {"demo.finish", "session.close"}:
                        await ws.close(code=dp.CLOSE_FINISHED, reason="Demo finished")
                        return None
                    # No narration/Q&A/SDP is accepted before the avatar is connected.
                    receive = asyncio.create_task(ws.receive())
            texts, _ = await task
            slides = copy.deepcopy(deck.get("slides") or [])
            for i, slide in enumerate(slides):
                if isinstance(slide, dict):
                    slide["notes"] = texts[str(slide.get("index", i))]
            return slides
    finally:
        receive.cancel()
        if not task.done():
            task.cancel()
        await asyncio.gather(receive, task, return_exceptions=True)
