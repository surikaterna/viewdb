import debug = require('debug');
import type { SocketClientOptions, VdbReadinessState, VdbSocket } from '../types';

const warn = debug('viewdb:warn');
const requestIds = new WeakMap<VdbSocket, number>();
function nextRequestId(socket: VdbSocket): number {
  const id = requestIds.get(socket) ?? 10;
  requestIds.set(socket, id + 1);
  return id;
}
type Reply = (err: Error | null, result?: any) => void;

interface Request {
  id: number;
  payload: Record<string, any>;
  callback?: Reply;
  subscription: boolean;
  sent: boolean;
}

class Client {
  private socket?: VdbSocket;
  private requests = new Map<number, Request>();
  private state: VdbReadinessState = 'disconnected';
  private timer?: ReturnType<typeof setTimeout>;
  private attempt?: object;
  private generation?: string;

  constructor(
    socket?: VdbSocket,
    private readonly options: SocketClientOptions = {}
  ) {
    if (socket) this.connect(socket);
  }

  get waitsForReadiness(): boolean {
    return !!this.options.readiness;
  }

  get readinessPending(): boolean {
    return this.waitsForReadiness && this.state !== 'ready';
  }

  connect(socket: VdbSocket): void {
    if (this.socket === socket) return;
    if (this.waitsForReadiness && (typeof socket.connected !== 'boolean' || !socket.off || !socket.timeout)) {
      throw new Error('ViewDB readiness requires a socket with lifecycle and timed acknowledgment support');
    }
    this.close();
    this.socket = socket;
    const receive = (response: { i: number; p?: unknown; e?: string }) => {
      if (this.socket === socket) this.onResponse(response);
    };
    this.removeResponseListener = () => socket.off?.('/vdb/response', receive);
    socket.on('/vdb/response', receive);
    if (!this.waitsForReadiness) return;
    socket.on('/vdb/ready', this.probeReadiness);
    socket.on('connect', this.onConnect);
    socket.on('disconnect', this.onDisconnect);
    if (socket.connected) this.onConnect();
  }

  private removeResponseListener?: () => void;

  close(): void {
    const socket = this.socket;
    if (!socket) return;
    this.socket = undefined;
    this.removeResponseListener?.();
    this.removeResponseListener = undefined;
    if (this.waitsForReadiness) {
      socket.off?.('/vdb/ready', this.probeReadiness);
      socket.off?.('connect', this.onConnect);
      socket.off?.('disconnect', this.onDisconnect);
    }
    clearTimeout(this.timer);
    this.requests.forEach((request) => {
      if (request.subscription) this.stopOnServer(socket, request);
      else this.fail(request, new Error('ViewDB client closed'));
    });
    this.requests.clear();
    this.attempt = undefined;
    this.generation = undefined;
    this.setState('disconnected');
  }

  request(payload: Record<string, any>, callback?: Reply, persistent = false): number {
    // Unsent registrations are cancelled locally by their subscription handle.
    if (payload['observe.stop'] && !this.socket) return -1;
    if (this.waitsForReadiness && payload['observe.stop']) {
      const id = nextRequestId(this.socket!);
      if (this.generation && this.socket?.connected) this.emitRequest(this.socket, id, payload);
      return id;
    }
    return this.enqueue(payload, callback, persistent).id;
  }

  subscribe(payload: Record<string, any>, callback: Reply): { stop: () => void } {
    const request = this.enqueue(payload, callback, true);
    return {
      stop: () => {
        this.requests.delete(request.id);
      }
    };
  }

  // Existing integrations explicitly signal when their legacy connection is ready.
  onClientReconnected(): void {
    if (this.waitsForReadiness) return;
    const outstanding = Array.from(this.requests.values());
    this.requests.clear();
    for (const request of outstanding) {
      if (request.subscription) request.callback?.('reconnected' as unknown as Error);
    }
  }

  private enqueue(payload: Record<string, any>, callback: Reply | undefined, subscription: boolean): Request {
    const request = { id: nextRequestId(this.socket!), payload, callback, subscription, sent: false };
    if (this.state === 'failed' && !subscription) {
      this.fail(request, new Error('ViewDB is not ready'));
    } else {
      this.requests.set(request.id, request);
      if (!this.waitsForReadiness || (this.state === 'ready' && this.socket?.connected)) this.send(request);
    }
    return request;
  }

  private send(request: Request): void {
    request.sent = true;
    this.emitRequest(this.socket!, request.id, request.payload);
    if (!request.callback) this.requests.delete(request.id);
  }

  private emitRequest(socket: VdbSocket, id: number, payload: object): void {
    const generation = this.generation;
    socket.emit('/vdb/request', generation ? { i: id, p: payload, generation } : { i: id, p: payload });
  }

  private stopOnServer(socket: VdbSocket, request: Request): void {
    if (!request.sent || (this.waitsForReadiness && !socket.connected) || !request.payload.observe || !request.payload.id) return;
    // Legacy Socket.IO clients buffer both the registration and its cancellation.
    this.emitRequest(socket, nextRequestId(socket), { 'observe.stop': { h: request.payload.id } });
  }

  private onResponse(response: { i: number; p?: unknown; e?: string }): void {
    const { i, p, e } = response;
    if (!this.waitsForReadiness && e) throw new Error(e);
    const request = this.requests.get(i);
    if (!request?.sent) {
      warn('Response for unregistered request', response);
      return;
    }
    if (!request.subscription) this.requests.delete(i);
    request.callback?.(e ? new Error(e) : null, p);
  }

  private onConnect = (): void => {
    if (this.state !== 'disconnected') return;
    this.attempt = {};
    this.timer = setTimeout(() => this.failReadiness('Timed out waiting for ViewDB readiness'), this.readinessTimeout);
    this.setState('waiting');
    this.probeReadiness();
  };

  private get readinessTimeout(): number {
    return this.options.readiness?.timeoutMs ?? 15_000;
  }

  // Socket.IO may recover an old notification. It can prompt a probe, but only
  // a direct acknowledgment for the current attempt can release requests.
  private probeReadiness = (): void => {
    const { socket, attempt } = this;
    if (!socket?.connected || !attempt || this.generation) return;
    socket.timeout!(this.readinessTimeout).emit('/vdb/ready/request', (err: Error | null, reply: unknown) => {
      if (err || this.attempt !== attempt || !socket.connected || this.generation || !reply || typeof reply !== 'object') return;
      if ('error' in reply && typeof reply.error === 'string') {
        clearTimeout(this.timer);
        this.failReadiness(reply.error);
        return;
      }
      if (!('generation' in reply) || typeof reply.generation !== 'string' || !reply.generation) return;
      clearTimeout(this.timer);
      this.generation = reply.generation;
      this.state = 'ready';
      this.requests.forEach((request) => {
        if (this.attempt === attempt && socket.connected && !request.sent) this.send(request);
      });
      if (this.attempt === attempt) this.options.readiness?.onStateChange?.('ready');
    });
  };

  private failReadiness(message: string): void {
    const error = new Error(message);
    this.requests.forEach((request) => {
      if (!request.subscription) this.fail(request, error);
    });
    this.setState('failed');
  }

  private onDisconnect = (): void => {
    clearTimeout(this.timer);
    this.attempt = undefined;
    this.generation = undefined;
    const error = new Error('ViewDB connection interrupted');
    for (const request of Array.from(this.requests.values())) {
      if (!request.subscription) {
        this.fail(request, error);
      } else if (request.sent) {
        this.requests.delete(request.id);
        request.id = nextRequestId(this.socket!);
        request.sent = false;
        this.requests.set(request.id, request);
      }
    }
    this.setState('disconnected');
  };

  private fail(request: Request, error: Error): void {
    this.requests.delete(request.id);
    const callback = request.callback;
    if (callback) queueMicrotask(() => callback(error));
  }

  private setState(state: VdbReadinessState): void {
    if (this.state === state) return;
    this.state = state;
    this.options.readiness?.onStateChange?.(state);
  }
}

export = Client;
