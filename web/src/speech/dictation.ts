import type { WorkerRequest, WorkerResponse } from './whisper.worker';

/** Spraakmodellen (Whisper, lokaal) met hun kwantisatie; size = de eerste download (op de GPU altijd q4, dat is bij de kleinere modellen groter). */
export const MODELS = {
  base: { id: 'onnx-community/whisper-base', dtype: 'q8', label: 'Snel', size: '80-145 MB' },
  small: { id: 'onnx-community/whisper-small', dtype: 'q8', label: 'Nauwkeurig', size: '250-300 MB' },
  // q8 zou ruim 1 GB zijn; q4 houdt hem rond de 760 MB met nauwelijks kwaliteitsverlies bij dit grote model.
  turbo: { id: 'onnx-community/whisper-large-v3-turbo', dtype: 'q4', label: 'Beste', size: '~760 MB' },
} as const;
export type SpeechModel = keyof typeof MODELS;
export type SpeechLanguage = 'nl' | 'en' | 'auto';
/** auto: GPU als die werkt, anders CPU; gpu: alleen de GPU, met een fout als dat niet lukt. */
export type SpeechDevice = WorkerRequest['device'];

const LANGUAGE_NAME: Record<SpeechLanguage, string | null> = { nl: 'dutch', en: 'english', auto: null };

let worker: Worker | null = null;
let onProgress: ((percent: number) => void) | null = null;
let pending: { resolve: (value: WorkerResponse) => void } | null = null;

const getWorker = () => {
  if (!worker) {
    worker = new Worker(new URL('./whisper.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      if (event.data.type === 'progress') {
        onProgress?.(event.data.percent);
      } else {
        pending?.resolve(event.data);
        pending = null;
      }
    };
  }
  return worker;
};

// Een worker houdt één apparaat aan: onnxruntime kan na het laden (of een mislukte GPU-start) niet meer wisselen.
let workerDevice: SpeechDevice | null = null;
let gpuFailed = false;

const stopWorker = () => {
  worker?.terminate();
  worker = null;
};

const run = async (request: WorkerRequest, progress?: (percent: number) => void): Promise<WorkerResponse> => {
  const device = request.device === 'auto' && gpuFailed ? 'cpu' : request.device;
  if (device !== workerDevice) {
    stopWorker();
    workerDevice = device;
  }
  const response = await new Promise<WorkerResponse>((resolve) => {
    onProgress = progress ?? null;
    pending = { resolve };
    getWorker().postMessage({ ...request, device });
  });
  if (response.type === 'error' && response.webgpuFailed) {
    stopWorker();
    if (request.device === 'auto') {
      // WebGPU werkt hier niet (stuurprogramma): opnieuw op de CPU.
      gpuFailed = true;
      return run(request, progress);
    }
  }
  return response;
};

// De worker kan maar één verzoek tegelijk aan; een tweede zou het antwoord van het eerste krijgen.
let queue: Promise<unknown> = Promise.resolve();
const call = (request: WorkerRequest, progress?: (percent: number) => void): Promise<WorkerResponse> => {
  const result = queue.then(() => run(request, progress));
  queue = result.catch(() => undefined);
  return result;
};

/** Laadt het model alvast (downloadt het de eerste keer), zodat het omzetten straks direct kan. */
const loadModel = async (model: SpeechModel, device: SpeechDevice, progress: (percent: number) => void) => {
  const response = await call({ type: 'load', model: MODELS[model].id, dtype: MODELS[model].dtype, device }, progress);
  if (response.type === 'error') {
    throw new Error(response.message);
  }
};

const transcribe = async (audio: Float32Array, model: SpeechModel, language: SpeechLanguage, device: SpeechDevice) => {
  const response = await call({ type: 'transcribe', model: MODELS[model].id, dtype: MODELS[model].dtype, audio, language: LANGUAGE_NAME[language], device });
  if (response.type === 'error') {
    throw new Error(response.message);
  }
  return response.type === 'result' ? response.text : '';
};

const SAMPLE_RATE = 16000;
const FRAME = SAMPLE_RATE / 10;
const PAUSE_FRAMES = 14;
const MAX_FRAMES = 250;
const SPEECH_LEVEL = 0.006;

const WORKLET = `registerProcessor('opname', class extends AudioWorkletProcessor {
  buffer = new Float32Array(${FRAME / 2});
  filled = 0;
  process([input]) {
    for (const sample of input[0] ?? []) {
      this.buffer[this.filled++] = sample;
      if (this.filled === this.buffer.length) {
        this.port.postMessage(this.buffer);
        this.filled = 0;
      }
    }
    return true;
  }
});`;

/** Neemt op met de microfoon als mono 16 kHz audio, zoals Whisper het wil; read() mag tijdens de opname. */
const openMicrophone = async () => {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  const context = new AudioContext({ sampleRate: SAMPLE_RATE });
  let samples = new Float32Array(SAMPLE_RATE * 30);
  let length = 0;
  const close = () => {
    stream.getTracks().forEach((track) => track.stop());
    if (context.state !== 'closed') {
      void context.close();
    }
  };
  const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
  try {
    await context.audioWorklet.addModule(url);
    const node = new AudioWorkletNode(context, 'opname', { channelCount: 1, channelCountMode: 'explicit' });
    node.port.onmessage = (event: MessageEvent<Float32Array>) => {
      if (length + event.data.length > samples.length) {
        const larger = new Float32Array(samples.length * 2);
        larger.set(samples);
        samples = larger;
      }
      samples.set(event.data, length);
      length += event.data.length;
    };
    // De uitvoer blijft stil; zonder verbinding met de uitgang wordt de node niet verwerkt.
    context.createMediaStreamSource(stream).connect(node).connect(context.destination);
  } catch (error) {
    close();
    throw error;
  } finally {
    URL.revokeObjectURL(url);
  }
  return { close, length: () => length, read: (from: number, to: number) => samples.slice(from, Math.min(to, length)) };
};

const frameLevels = (audio: Float32Array) =>
  Array.from({ length: Math.ceil(audio.length / FRAME) }, (_, index) => {
    const frame = audio.subarray(index * FRAME, (index + 1) * FRAME);
    return Math.sqrt(frame.reduce((sum, sample) => sum + sample * sample, 0) / frame.length);
  });

/** Het frame waarop de zin af is: midden in een spreekpauze, of het stilste punt als er te lang geen pauze valt. */
const findCut = (levels: number[]): number | null => {
  let silent = 0;
  let spoken = false;
  for (let index = 0; index < levels.length; index++) {
    if (levels[index] >= SPEECH_LEVEL) {
      spoken = true;
      silent = 0;
    } else if (++silent >= PAUSE_FRAMES && spoken) {
      return index + 1 - PAUSE_FRAMES / 2;
    }
  }
  if (levels.length < MAX_FRAMES) {
    return null;
  }
  const from = MAX_FRAMES - 100;
  const tail = levels.slice(from);
  return from + tail.indexOf(Math.min(...tail)) + 1;
};

const join = (...parts: string[]) => parts.filter(Boolean).join(' ');

export type Dictation = { stop: () => Promise<string>; cancel: () => void };

/**
 * Dicteert live: tijdens het praten wordt de lopende zin steeds opnieuw omgezet en na een pauze vastgezet.
 * onText krijgt telkens de hele tekst tot nu toe; stop() verwerkt de rest en geeft de eindtekst, of de fout uit de opname.
 */
export const startDictation = async (
  model: SpeechModel,
  language: SpeechLanguage,
  device: SpeechDevice,
  handlers: { onText: (text: string) => void; onProgress: (percent: number) => void; onReady: () => void; onError: () => void },
): Promise<Dictation> => {
  const microphone = await openMicrophone();
  let state: 'recording' | 'stopping' | 'cancelled' = 'recording';

  const loop = async () => {
    await loadModel(model, device, (percent) => state !== 'cancelled' && handlers.onProgress(percent));
    if (state === 'recording') {
      handlers.onReady();
    }
    let fixed = '';
    let start = 0;
    let previousEnd = 0;
    while (state !== 'cancelled') {
      const stopping = state === 'stopping';
      const total = microphone.length();
      const audio = microphone.read(start, start + MAX_FRAMES * FRAME);
      const end = start + audio.length;
      if (stopping && audio.length === 0) {
        break;
      }
      if (!stopping && end === total && end - previousEnd < SAMPLE_RATE / 2) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
      previousEnd = end;
      const levels = frameLevels(audio);
      // Stilte overslaan: Whisper verzint daar tekst bij. De laatste frames blijven staan, daar kan een woord beginnen.
      if (!levels.some((level) => level >= SPEECH_LEVEL)) {
        start = stopping && end === total ? end : Math.max(start, end - 3 * FRAME);
        continue;
      }
      const cut = findCut(levels) ?? (stopping && end === total ? levels.length : null);
      const text = await transcribe(cut === null ? audio : audio.slice(0, cut * FRAME), model, language, device);
      if (cut !== null) {
        fixed = join(fixed, text);
        start = Math.min(start + cut * FRAME, end);
        previousEnd = start;
      }
      if ((state as string) !== 'cancelled') {
        handlers.onText(cut === null ? join(fixed, text) : fixed);
      }
    }
    // Bij een heel zachte microfoon komt niets boven de spraakdrempel uit; dan alsnog alles in één keer.
    if (!fixed && state === 'stopping' && microphone.length() > 0) {
      fixed = await transcribe(microphone.read(0, microphone.length()), model, language, device);
    }
    return fixed;
  };

  const finished = loop();
  finished.catch(() => {
    microphone.close();
    if (state === 'recording') {
      handlers.onError();
    }
  });
  return {
    stop: () => {
      state = 'stopping';
      microphone.close();
      return finished;
    },
    cancel: () => {
      state = 'cancelled';
      microphone.close();
    },
  };
};
