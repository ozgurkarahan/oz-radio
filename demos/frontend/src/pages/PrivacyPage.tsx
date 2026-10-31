import { useEffect, useState } from 'react';
import { Alert, Button, PageHeader } from '../ui';
import { readBoot } from '../services/boot';
import { browserSignal, measurementOptedOut, PREFERENCE_EVENT, setMeasurementEnabled } from '../services/telemetry';

export default function PrivacyPage() {
  const [off, setOff] = useState(measurementOptedOut);
  const [error, setError] = useState<string | null>(null);
  const enabled = readBoot()?.telemetry.enabled === true;
  const signal = browserSignal();
  useEffect(() => {
    const update = () => setOff(measurementOptedOut());
    window.addEventListener(PREFERENCE_EVENT, update);
    window.addEventListener('storage', update);
    return () => {
      window.removeEventListener(PREFERENCE_EVENT, update);
      window.removeEventListener('storage', update);
    };
  }, []);
  const toggle = () => {
    try {
      setMeasurementEnabled(off);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to save your preference. Measurement remains off.');
    }
    setOff(measurementOptedOut());
  };
  return (
    <section className="container page privacy-page">
      <PageHeader title="Privacy and measurement" lead="Understand what Oz Radio measures and control your choice in this browser." />
      <section aria-labelledby="measurement-choice">
        <h2 id="measurement-choice">Your choice</h2>
        <p role="status" data-testid="measurement-status">
          {!enabled ? 'Usage measurement is disabled for this deployment.'
            : signal ? 'Measurement is off because your browser sends Global Privacy Control or Do Not Track.'
              : off ? 'Measurement is off in this browser.' : 'Measurement is enabled in this browser.'}
        </p>
        {error && <Alert tone="error">{error}</Alert>}
        <Button onClick={toggle} disabled={signal} data-testid="measurement-toggle">
          {off ? 'Turn measurement on' : 'Turn measurement off'}
        </Button>
        <p>Your preference applies to this app, not the separate portfolio website. The button stores only
          {' '}<code>site-analytics-opt-out</code>. Browser privacy signals always take priority.
          A deployment-wide switch cannot be overridden here.</p>
      </section>
      <section aria-labelledby="measurement-data">
        <h2 id="measurement-data">What is measured</h2>
        <p>Cookieless usage measurement helps improve the app. It records these events:</p>
        <ul>
          <li><code>oz_load</code>: page template, referring domain, allowed campaign tags and loading timings.</li>
          <li><code>oz_vitals</code>: page performance and layout stability.</li>
          <li><code>oz_first_value</code>: first media playback or the live avatar&apos;s first word.</li>
          <li><code>oz_demo</code>: live-demo stage, outcome, timing and number of questions, never the questions.</li>
          <li><code>oz_media</code>: podcast/video format, active playback seconds, distinct content coverage and completion.
            Completion requires reaching the end after actually playing at least 90% of that rendition.</li>
          <li><code>oz_media_error</code>: media error code and recovery status.</li>
          <li><code>oz_ui_error</code>: error type, an app code-file location and page template, never error messages.</li>
        </ul>
        <p>Pauses, buffering and seeks do not add playback time. Background audio counts while it plays.
          Playback is not proof of human attention. A fresh random number links events within one page load;
          playback and snapshot counters exist only within it. They are not reused across visits.</p>
        <p>There are no tracking cookies, persistent tracking identifiers, fingerprints or cross-site visitor profiles.
          No media titles, content identifiers, signed URLs, questions, account identities or free-text content are sent.
          Azure derives approximate location and browser information from requests with IP masking enabled.</p>
      </section>
      <section aria-labelledby="measurement-processing">
        <h2 id="measurement-processing">Who processes the data</h2>
        <p>Ozgur Karahan operates this personal open-source sample. Usage measurement is processed by Microsoft
          Azure Application Insights in Sweden Central, in a Microsoft-provided Azure environment, and retained for
          90 days. Environment administrators can technically access it. The analytics resource is shared with
          the portfolio, but Oz Radio events are labelled separately.</p>
        <p>The app is hosted on Azure Container Apps. Operational and security logs used to deliver and protect the
          service are separate from this optional usage measurement. Disabling measurement does not disable those
          logs or delete previously received events. The player&apos;s local resume and speed preferences are also
          separate and are not sent as analytics identifiers.</p>
        <p>To ask about the data or exercise your rights, contact the operator through
          {' '}<a href="https://www.linkedin.com/in/karahanozgur/">LinkedIn</a>.
          You may also contact the <a href="https://www.cnil.fr/en">CNIL</a>.
          Because usage events are not tied to an identity, locating a particular person&apos;s events may not be possible.</p>
      </section>
    </section>
  );
}
