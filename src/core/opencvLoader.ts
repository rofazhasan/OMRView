/**
 * Bulletproof Production-Grade OpenCV.js Dynamic Loader
 *
 * Handles all Emscripten modular build variants:
 * 1. `window.cv` already initialized (`typeof cv.Mat === 'function'`)
 * 2. `window.cv` exposed as a Promise / Thenable (modern `@techstark/opencv-js` 4.9–4.12)
 *    — safely awaits it ONCE and deletes `.then` on the resolved instance to prevent
 *      infinite microtask thenable recursion.
 * 3. `Module.onRuntimeInitialized` callback.
 * 4. Multi-source fallback: local `/opencv.js` -> jsDelivr -> unpkg.
 */

let cvLoadPromise: Promise<any> | null = null;

function sanitizeCvInstance(instance: any): any {
  if (instance && typeof instance === 'object') {
    try {
      if ('then' in instance) {
        delete instance.then;
      }
    } catch {
      // Non-configurable property; ignore
    }
  }
  return instance;
}

export function isOpenCVLoaded(): boolean {
  if (typeof window === 'undefined') return false;
  const cv = (window as any).cv;
  return Boolean(cv && typeof cv.Mat === 'function');
}

async function unwrapIfThenable(candidate: any): Promise<any | null> {
  if (!candidate) return null;
  if (typeof candidate.Mat === 'function') {
    return sanitizeCvInstance(candidate);
  }
  if (typeof candidate.then === 'function') {
    const resolved = await new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('OpenCV Promise resolution timed out')), 12000);
      try {
        candidate.then((mod: any) => {
          clearTimeout(timer);
          resolve(mod);
        });
      } catch (err) {
        clearTimeout(timer);
        reject(err);
      }
    });
    if (resolved && typeof resolved.Mat === 'function') {
      return sanitizeCvInstance(resolved);
    }
  }
  return null;
}

export function loadOpenCV(localPaths: string[] = ['/opencv.js']): Promise<any> {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('OpenCV loader requires a browser runtime'));
  }

  if (isOpenCVLoaded()) {
    return Promise.resolve(sanitizeCvInstance((window as any).cv));
  }

  if (cvLoadPromise) {
    return cvLoadPromise;
  }

  cvLoadPromise = (async () => {
    // 1. Check if already attached on window (e.g., via <script async src="/opencv.js">)
    if ((window as any).cv) {
      try {
        const unwrapped = await unwrapIfThenable((window as any).cv);
        if (unwrapped) {
          (window as any).cv = unwrapped;
          return unwrapped;
        }
      } catch (e) {
        console.warn('[OpenCVLoader] Existing window.cv unwrap failed, falling back:', e);
      }
    }

    const sources = [
      ...localPaths,
      'https://cdn.jsdelivr.net/npm/@techstark/opencv-js@4.12.0-release.1/dist/opencv.js',
      'https://unpkg.com/@techstark/opencv-js@4.12.0-release.1/dist/opencv.js',
    ];

    let lastError: Error | null = null;
    for (const src of sources) {
      try {
        const instance = await loadScriptCandidate(src);
        (window as any).cv = sanitizeCvInstance(instance);
        return (window as any).cv;
      } catch (err: any) {
        console.warn(`[OpenCVLoader] Source failed (${src}):`, err?.message || err);
        lastError = err instanceof Error ? err : new Error(String(err));
      }
    }

    cvLoadPromise = null;
    throw lastError || new Error('Failed to load OpenCV.js from all configured sources');
  })();

  return cvLoadPromise;
}

function loadScriptCandidate(src: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const existing = document.getElementById('opencv-js-dynamic-script');
    if (existing) existing.remove();

    let settled = false;
    let pollInterval: ReturnType<typeof setInterval> | null = null;

    const cleanup = () => {
      if (pollInterval) {
        clearInterval(pollInterval);
        pollInterval = null;
      }
    };

    const finishOk = (inst: any) => {
      if (settled) return;
      settled = true;
      cleanup();
      clearTimeout(timeoutId);
      resolve(sanitizeCvInstance(inst));
    };

    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      clearTimeout(timeoutId);
      script.remove();
      reject(err);
    };

    const tryCandidate = async (cand: any) => {
      if (settled || !cand) return;
      try {
        const inst = await unwrapIfThenable(cand);
        if (inst) finishOk(inst);
      } catch {
        // Continue polling until timeout
      }
    };

    const prevModule = (window as any).Module || {};
    const prevInit = prevModule.onRuntimeInitialized;
    (window as any).Module = {
      ...prevModule,
      onRuntimeInitialized: () => {
        if (typeof prevInit === 'function') {
          try { prevInit(); } catch {}
        }
        tryCandidate((window as any).cv || (window as any).Module);
      },
    };

    const timeoutId = setTimeout(() => {
      finishErr(new Error(`Timed out loading OpenCV.js from ${src}`));
    }, 18000);

    const script = document.createElement('script');
    script.id = 'opencv-js-dynamic-script';
    script.src = src;
    script.async = true;
    script.crossOrigin = 'anonymous';

    script.onload = () => {
      tryCandidate((window as any).cv || (window as any).Module);
      pollInterval = setInterval(() => {
        tryCandidate((window as any).cv || (window as any).Module);
      }, 60);
    };

    script.onerror = () => {
      finishErr(new Error(`Network error loading OpenCV.js from ${src}`));
    };

    document.head.appendChild(script);
  });
}
