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

  constructor(
    socket?: VdbSocket,
    private readonly options: SocketClientOptions = {}
  ) {
    if (socket) this.connect(socket);
  }

  get waitsForReadiness(): boolean {
    return !!this.options.readiness;
  }

  connect(socket: VdbSocket): void {
    if (this.socket === socket) return;
    if (this.waitsForReadiness && (typeof socket.connected !== 'boolean' || !socket.off)) {
      throw new Error('ViewDB readiness requires a socket with connection lifecycle support');
    }
    this.close();
    this.socket = socket;
    const receive = (response: { i: number; p?: unknown; e?: string }) => {
      if (this.socket === socket) this.onResponse(response);
    };
    this.removeResponseListener = () => socket.off?.('/vdb/response', receive);
    socket.on('/vdb/response', receive);
    if (!this.waitsForReadiness) return;
    socket.on('/vdb/ready', this.onReady);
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
      socket.off?.('/vdb/ready', this.onReady);
      socket.off?.('connect', this.onConnect);
      socket.off?.('disconnect', this.onDisconnect);
    }
    clearTimeout(this.timer);
    this.requests.forEach((request) => {
      if (request.subscription) this.stopOnServer(socket, request);
      else this.fail(request, new Error('ViewDB client closed'));
    });
    this.requests.clear();
    this.setState('disconnected');
  }

  request(payload: Record<string, any>, callback?: Reply, persistent = false): number {
    // Unsent registrations are cancelled locally by their subscription handle.
    if (payload['observe.stop'] && !this.socket) return -1;
    if (this.waitsForReadiness && payload['observe.stop']) {
      const id = nextRequestId(this.socket!);
      if (this.state === 'ready' && this.socket?.connected) this.emit(this.socket, '/vdb/request', { i: id, p: payload });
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
    if (!this.emit(this.socket!, '/vdb/request', { i: request.id, p: request.payload })) {
      request.sent = false;
    } else if (!request.callback) {
      this.requests.delete(request.id);
    }
  }

  private emit(socket: VdbSocket, event: string, payload: object): boolean {
    socket.emit(event, payload);
    const buffer = this.waitsForReadiness ? socket.sendBuffer : undefined;
    if (buffer) {
      const data = buffer[buffer.length - 1]?.data;
      if (data?.[0] === event && data[1] === payload) {
        // Socket.IO can buffer even volatile emits after heartbeat expiry but before
        // disconnect. Remove only our packet: the buffer flushes before `connect`.
        buffer.pop();
        return false;
      }
    }
    return true;
  }

  private stopOnServer(socket: VdbSocket, request: Request): void {
    if (!request.sent || (this.waitsForReadiness && !socket.connected) || !request.payload.observe || !request.payload.id) return;
    // Legacy Socket.IO clients buffer both the registration and its cancellation.
    this.emit(socket, '/vdb/request', { i: nextRequestId(socket), p: { 'observe.stop': { h: request.payload.id } } });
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
    const socket = this.socket!;
    const timeoutMs = this.options.readiness?.timeoutMs ?? 15_000;
    this.timer = setTimeout(() => {
      this.requests.forEach((request) => {
        if (!request.subscription) this.fail(request, new Error('Timed out waiting for ViewDB readiness'));
      });
      this.setState('failed');
    }, timeoutMs);
    this.setState('waiting');
    // Ask after the current turn, so synchronous app listeners can restore context first.
    queueMicrotask(() => {
      if (this.socket === socket && socket.connected && this.state === 'waiting') this.emit(socket, '/vdb/ready/request', {});
    });
  };

  private onReady = (): void => {
    const socket = this.socket;
    queueMicrotask(() => {
      if (this.socket !== socket || !socket?.connected || (this.state !== 'waiting' && this.state !== 'failed')) return;
      clearTimeout(this.timer);
      this.state = 'ready';
      this.requests.forEach((request) => {
        if (this.state === 'ready' && this.socket === socket && socket.connected && !request.sent) this.send(request);
      });
      if (this.state === 'ready' && this.socket === socket) this.options.readiness?.onStateChange?.('ready');
    });
  };

  private onDisconnect = (): void => {
    clearTimeout(this.timer);
    for (const request of Array.from(this.requests.values())) {
      if (!request.sent) continue;
      if (request.subscription) {
        this.requests.delete(request.id);
        request.id = nextRequestId(this.socket!);
        if (request.payload.observe) request.payload = { ...request.payload, replay: true };
        request.sent = false;
        this.requests.set(request.id, request);
      } else {
        this.fail(request, new Error('ViewDB connection interrupted'));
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
