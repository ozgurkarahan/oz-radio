import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { type DeckDetail, isAdminSlide, mergeDeckTranslations, translateDeckNotes, deckNeedsNotesTranslation } from './decksApi';

function sourceKey(deck: DeckDetail | null, language: string): string {
  return JSON.stringify([deck?.deck_id, language, deck?.language, deck?.slides.map((s) =>
    isAdminSlide(s) ? [s.index, s.notes, s.body, s.title] : [s.index])]);
}

/** Validate the source-versioned server cache before speaking; late results never replace another deck. */
export function useDeckNarration(deck: DeckDetail | null, language: string, enabled: boolean,
  setDeck: Dispatch<SetStateAction<DeckDetail | null>>) {
  const key = sourceKey(deck, language);
  const needed = enabled && !!deck && language !== (deck.language || 'en-US');
  const [result, setResult] = useState<{ key: string; error: string | null } | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!needed || !deck) return;
    const controller = new AbortController();
    setResult(null);
    void translateDeckNotes(deck.deck_id, language, controller.signal).then((response) => {
      if (controller.signal.aborted) return;
      const merged = mergeDeckTranslations(deck, language, response.translated_notes);
      if (deckNeedsNotesTranslation(merged, language)) throw new Error('Some slides could not be translated. Please try again.');
      setDeck((current) => current && sourceKey(current, language) === key
        ? mergeDeckTranslations(current, language, response.translated_notes) : current);
      setResult({ key, error: null });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setResult({ key, error: error instanceof Error ? error.message : 'Translation failed. Please try again.' });
    });
    return () => controller.abort();
    // `key` represents source content only; merging translations must not start another request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, needed, retry, setDeck]);
  return {
    ready: !needed || (result?.key === key && !result.error),
    error: needed && result?.key === key ? result.error : null,
    retry: () => setRetry((value) => value + 1),
  };
}
