import { useEffect, useRef, useState } from 'react';

const LONGEST_MS = 60_000;

/** Records speech with the microphone. Browsers allow this only over https or on localhost. */
export function useRecorder(onDone: (recording: Blob) => void, onError: (message: string) => void) {
  const [seconds, setSeconds] = useState<number | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const cancelled = useRef(false);
  const supported = typeof MediaRecorder !== 'undefined' && !!navigator.mediaDevices;

  useEffect(() => {
    cancelled.current = false;
    return () => {
      cancelled.current = true;
      if (recorder.current?.state === 'recording') recorder.current.stop();
    };
  }, []);

  const recording = seconds !== null;
  useEffect(() => {
    if (!recording) return;
    const started = performance.now();
    const timer = setInterval(() => {
      const passed = performance.now() - started;
      setSeconds(Math.floor(passed / 1000));
      if (passed >= LONGEST_MS && recorder.current?.state === 'recording') recorder.current.stop();
    }, 250);
    return () => clearInterval(timer);
  }, [recording]);

  async function start() {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      return onError('The microphone cannot be used. Please type your message.');
    }
    const release = () => stream.getTracks().forEach((track) => track.stop());
    if (cancelled.current) return release();

    const chunks: Blob[] = [];
    const created = new MediaRecorder(stream);
    recorder.current = created;
    created.ondataavailable = ({ data }) => chunks.push(data);
    created.onstop = () => {
      release();
      if (cancelled.current) return;
      setSeconds(null);
      onDone(new Blob(chunks, { type: created.mimeType }));
    };
    created.start();
    setSeconds(0);
  }

  return { supported, seconds, start, stop: () => recorder.current?.stop() };
}
