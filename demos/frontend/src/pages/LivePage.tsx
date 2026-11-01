import { useState, useEffect } from 'react';
import { Mic } from 'lucide-react';
import PptUpload from '../components/PptUpload';
import PresentationList from '../components/PresentationList';
import SlideViewer from '../components/SlideViewer';
import AvatarPanel from '../components/AvatarPanel';
import LanguageSelector from '../components/LanguageSelector';
import QaChat from '../components/QaChat';
import { getSlides, getTranslationsStatus, translateNotes, type Presentation } from '../services/api';
import { narrationFor } from '../services/narration';
import { initializeTeams } from '../services/teams';
import { useAuth } from '../services/auth';
import { AdminOnly, GatedPanel } from '../components/AuthGate';
import { Alert, Button, PageHeader, Spinner, humanizeTitle, pluralize } from '../ui';
import '../styles/pages/live.css';

const EYEBROW = 'Create · Present live';

export default function LivePage() {
  const auth = useAuth();
  if (auth.loading) {
    return (
      <div className="container page live-page">
        <Spinner label="Loading…" />
      </div>
    );
  }
  if (!auth.is_admin) {
    return (
      <div className="container page live-page">
        <PageHeader
          eyebrow={EYEBROW}
          title="Present a deck live"
          lead="An AI avatar presents your PowerPoint slide by slide, in your language, and answers questions about it."
        />
        <GatedPanel
          icon={Mic}
          title="Uploading decks for live presentation is for the site owner"
          description="The owner uploads a PowerPoint deck with speaker notes and a live AI avatar presents it in their language, with slide-aware Q&A. You can start the live demo of a published deck without signing in, or browse the decks and videos."
          action="upload your own decks for live presentation"
          links={[{ href: '/decks', label: 'Browse the decks' }, { href: '/video/library', label: 'Browse the video library' }]}
        />
      </div>
    );
  }
  return <LivePresenter />;
}

function deckTitle(filename: string): string {
  return humanizeTitle(filename.replace(/\.pptx$/i, ''));
}

function LivePresenter() {
  const [presentation, setPresentation] = useState<Presentation | null>(null);
  const [currentSlide, setCurrentSlide] = useState(0);
  const [language, setLanguage] = useState('en-US');
  const [videoPlaying, setVideoPlaying] = useState(false);
  const [autoPlayVideo, setAutoPlayVideo] = useState(false);
  const [inTeams, setInTeams] = useState(false);

  // The Teams theme itself is synced onto <html data-theme> by the app shell;
  // here we only need to know whether we run inside Teams (compact spacing).
  useEffect(() => {
    initializeTeams().then((detected) => setInTeams(detected));
  }, []);

  const [translationStatus, setTranslationStatus] = useState<string | null>(null);
  const [translationResult, setTranslationResult] = useState<{ key: string; error: string | null } | null>(null);
  const [translationRetry, setTranslationRetry] = useState(0);
  const translationKey = JSON.stringify([presentation?.id, presentation?.language, language,
    presentation?.slides.map((s) => [s.index, s.notes, s.body, s.title])]);
  const needsTranslation = !!presentation && language !== (presentation.language || 'en-US');
  const narrationReady = !needsTranslation || (translationResult?.key === translationKey && !translationResult.error);
  const narrationError = needsTranslation && translationResult?.key === translationKey ? translationResult.error : null;

  useEffect(() => {
    if (!presentation || !needsTranslation) return;
    const controller = new AbortController();
    setTranslationResult(null);
    void translateNotes(presentation.id, language, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      const translations = new Map(result.translated_slides.map((s) => [s.index, s.translated_notes]));
      const slides = presentation.slides.map((s) => ({
        ...s, translated_notes: { ...s.translated_notes, [language]: translations.get(s.index) || '' },
      }));
      if (slides.some((s) => narrationFor(s, language, presentation.language).fallbackOriginal)) {
        throw new Error('Some slides could not be translated. Please try again.');
      }
      setPresentation((current) => current?.id === presentation.id ? { ...current, slides } : current);
      setTranslationResult({ key: translationKey, error: null });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setTranslationResult({
        key: translationKey, error: error instanceof Error ? error.message : 'Translation failed. Please try again.',
      });
    });
    return () => controller.abort();
    // Source-only key: receiving translated notes must not restart preparation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [translationKey, needsTranslation, translationRetry]);

  // Poll background batch-translation progress after a new upload.
  // When completed, re-fetch slides from Cosmos DB to get all translated_notes.
  useEffect(() => {
    if (!presentation) return;
    let cancelled = false;
    const poll = async () => {
      if (cancelled) return;
      try {
        const status = await getTranslationsStatus(presentation.id);
        if (cancelled) return;
        if (status.status === 'in_progress') {
          setTranslationStatus(`Translating notes: ${status.completed}/${status.total} languages...`);
          setTimeout(poll, 3000);
        } else if (status.status === 'completed') {
          setTranslationStatus(null);
          // Re-fetch slides to get all translated_notes from Cosmos DB
          try {
            const fresh = await getSlides(presentation.id);
            if (!cancelled) setPresentation(fresh);
          } catch (e) {
            console.warn('Failed to refresh slides after translation:', e);
          }
        } else {
          setTranslationStatus(null);
        }
      } catch {
        if (!cancelled) setTranslationStatus(null);
      }
    };
    poll();
    return () => { cancelled = true; };
  }, [presentation?.id]);

  const rootClass = ['container', 'page', 'live-page', inTeams && 'live--teams'].filter(Boolean).join(' ');

  return (
    <div className={rootClass}>
      {!presentation ? (
        <PageHeader
          className="live-header"
          eyebrow={EYEBROW}
          title="Present a deck live"
          lead={inTeams ? undefined : 'Upload a PowerPoint file (.pptx) with speaker notes. The AI avatar presents your slides with multilingual text-to-speech and answers questions from the room.'}
        />
      ) : (
        <PageHeader
          className="live-header"
          back={{ onClick: () => { setPresentation(null); setCurrentSlide(0); }, label: 'Back to presentations' }}
          eyebrow={`${EYEBROW} · ${pluralize(presentation.slide_count ?? presentation.slides.length, 'slide')}`}
          title={deckTitle(presentation.filename)}
          actions={<LanguageSelector presenter value={language} onChange={setLanguage} variant="light" />}
        />
      )}

      {translationStatus && (
        <Alert className="live-page__status">
          <span className="cluster live-page__status-row">
            <span className="spinner" aria-hidden />
            {translationStatus}
          </span>
        </Alert>
      )}
      {narrationError && <Alert tone="error">{narrationError} <Button onClick={() => setTranslationRetry((n) => n + 1)}>Retry translation</Button></Alert>}

      {!presentation ? (
        <div className="live-start">
          <section className="live-start__upload" aria-labelledby="live-upload-title">
            <h2 id="live-upload-title" className="eyebrow live-start__title">Upload a presentation</h2>
            <PptUpload onUploaded={setPresentation} />
          </section>
          <div className="live-start__list">
            <PresentationList onSelect={(p) => { setPresentation(p); setCurrentSlide(0); }} />
          </div>
        </div>
      ) : (
        <div className="live-presenter">
          <div className="live-presenter__main">
            <SlideViewer
              presentation={presentation}
              currentSlide={currentSlide}
              onSlideChange={setCurrentSlide}
              language={language}
              autoPlayVideo={autoPlayVideo}
              onVideoPlayingChange={(playing) => {
                setVideoPlaying(playing);
                if (playing) setAutoPlayVideo(false);
              }}
            />
          </div>
          <aside className="live-presenter__rail" aria-label="Presenter">
            <AvatarPanel
              presentation={presentation}
              currentSlide={currentSlide}
              language={language}
              onSlideChange={setCurrentSlide}
              videoPlaying={videoPlaying}
              onRequestVideoAutoPlay={() => setAutoPlayVideo(true)}
              presentationId={presentation.id}
              narrationReady={narrationReady}
              narrationError={narrationError}
            />
            <div className="live-presenter__qa">
              <AdminOnly action="chat with the presenter agent">
                <QaChat
                  presentationId={presentation.id}
                  slideIndex={currentSlide}
                  language={language}
                />
              </AdminOnly>
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}
