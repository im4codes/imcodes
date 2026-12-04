import { expect } from 'vitest';

type Listener = () => void;

class FakeElement {
  textContent = '';
  disabled = false;
  hidden = false;
  href = '';
  download = '';
  rel = '';
  value = 0;
  clicked = false;
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Listener>();

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  addEventListener(name: string, listener: Listener): void {
    this.listeners.set(name, listener);
  }

  click(): void {
    this.clicked = true;
    this.listeners.get('click')?.();
  }

  remove(): void {}
}

class FakeXhr {
  static readonly DONE = 4;

  readyState = 1;
  status = 0;
  responseType = '';
  response: unknown = null;
  timeout = 0;
  withCredentials = true;
  method = '';
  url = '';
  async = false;
  body: string | null = null;
  aborted = false;
  onprogress: ((event: { loaded: number; lengthComputable: boolean; total: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  onload: (() => void) | null = null;
  readonly requestHeaders = new Map<string, string>();

  open(method: string, url: string, async: boolean): void {
    this.method = method;
    this.url = url;
    this.async = async;
  }

  setRequestHeader(name: string, value: string): void {
    this.requestHeaders.set(name.toLowerCase(), value);
  }

  send(body: string | null): void {
    this.body = body;
  }

  abort(): void {
    if (this.readyState === FakeXhr.DONE) return;
    this.aborted = true;
    this.readyState = FakeXhr.DONE;
    this.onabort?.();
  }

  progress(loaded: number, total?: number): void {
    this.onprogress?.({
      loaded,
      lengthComputable: total !== undefined,
      total: total ?? 0,
    });
  }

  finish(status: number, response: unknown): void {
    this.status = status;
    this.response = response;
    this.readyState = FakeXhr.DONE;
    this.onload?.();
  }
}

export function bootstrapScript(html: string): string {
  const scripts = [...html.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g)];
  expect(scripts).toHaveLength(1);
  return scripts[0]?.[1] ?? '';
}

export function runBootstrapPage(html: string, input: {
  fragment?: string; historyThrows?: boolean; crypto?: Pick<Crypto, 'subtle'> | null;
} = {}) {
  const elements = new Map<string, FakeElement>([
    ['download-status', new FakeElement()],
    ['download-detail', new FakeElement()],
    ['download-progress', new FakeElement()],
    ['download-cancel', new FakeElement()],
  ]);
  const anchors: FakeElement[] = [];
  const pageListeners = new Map<string, Listener>();
  const replaced: string[] = [];
  const revoked: string[] = [];
  const createdBlobs: Blob[] = [];
  let objectId = 0;
  let now = 0;
  const requests: FakeXhr[] = [];
  const document = {
    getElementById(id: string) {
      return elements.get(id) ?? null;
    },
    createElement(tag: string) {
      expect(tag).toBe('a');
      const anchor = new FakeElement();
      anchors.push(anchor);
      return anchor;
    },
    body: {
      appendChild(_element: FakeElement) {},
    },
  };
  const location = {
    hash: input.fragment ?? '#ticket=ticket_secret_123456',
    origin: 'https://bootstrap.example',
    pathname: '/api/enroll/v2/bootstrap',
    search: '',
  };
  const history = {
    replaceState(_state: null, _title: string, url: string) {
      if (input.historyThrows) throw new Error('history unavailable');
      replaced.push(url);
      location.hash = '';
    },
  };
  class BrowserUrl extends URL {
    static createObjectURL(blob: Blob) {
      createdBlobs.push(blob);
      objectId += 1;
      return `blob:download-${objectId}`;
    }
    static revokeObjectURL(url: string) {
      revoked.push(url);
    }
  }
  const execute = new Function(
    'location',
    'history',
    'document',
    'XMLHttpRequest',
    'Intl',
    'performance',
    'URL',
    'Blob',
    'setTimeout',
    'addEventListener',
    'crypto',
    bootstrapScript(html),
  );
  execute(
    location,
    history,
    document,
    class extends FakeXhr {
      override send(body: string | null): void {
        expect(location.hash).toBe('');
        super.send(body);
        requests.push(this);
      }
    },
    Intl,
    { now: () => now },
    BrowserUrl,
    Blob,
    (callback: Listener) => callback(),
    (name: string, listener: Listener) => pageListeners.set(name, listener),
    input.crypto === undefined ? globalThis.crypto : input.crypto,
  );
  return {
    elements,
    anchors,
    pageListeners,
    replaced,
    revoked,
    createdBlobs,
    requests,
    setNow(value: number) {
      now = value;
    },
  };
}
