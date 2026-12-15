import debug = require('debug');
import type { SocketClientOptions, VdbReadinessState, VdbSocket } from '../types';

const warn = debug('viewdb:warn');
const DEFAULT_READINESS_TIMEOUT_MS = 15_000;
type Reply = (err: Error | null, result?: any) => void;

interface Request {
  id: number;
  payload: Record<string, any>;
  callback?: Reply;
  persistent: boolean;
  sent: boolean;
}

class Client {
  private socket?: VdbSocket;
  private requests = new Map<number, Request>();
  private nextId = 10;
  private state: VdbReadinessState = 'disconnected';
  private generation = 0;
  private timer?: NodeJS.Timeout;

  constructor(
    socket?: VdbSocket,
    private readonly options: SocketClientOptions = {}
  ) {
    if (socket) this.connect(socket);
  }

  connect(socket: VdbSocket): void {
    if (socket === this.socket) return;
    if (this.options.readiness && (typeof socket.connected !== 'boolean' || !socket.off)) {
      throw new Error('ViewDB readiness requires a socket with connection lifecycle support');
    }
    if (this.socket) this.close();
    this.socket = socket;
    socket.on('/vdb/response', this.onResponse);
    if (this.options.readiness) {
      socket.on('/vdb/ready', this.onReady);
      socket.on('connect', this.onConnect);
      socket.on('disconnect', this.onDisconnect);
      if (socket.connected) {
        this.onConnect();
        // A lazily created client may have missed the server's announcement.
        if (this.socket === socket && socket.connected) socket.emit('/vdb/ready/request');
      }
    }
  }

  close(): void {
    const socket = this.socket;
    if (!socket) return;
    this.socket = undefined;
    socket.off?.('/vdb/response', this.onResponse);
    if (this.options.readiness) {
      socket.off?.('/vdb/ready', this.onReady);
      socket.off?.('connect', this.onConnect);
      socket.off?.('disconnect', this.onDisconnect);
    }
    this.generation++;
    clearTimeout(this.timer);
    this.failReads(new Error('ViewDB client closed'), false);
    this.requests.forEach((request) => {
      this.stopSubscription(socket, request);
    });
    this.requests.clear();
    this.setState('disconnected');
  }

  request(payload: Record<string, any>, callback?: Reply, persistent = false): number {
    return this.enqueue(payload, callback, persistent).id;
  }

  subscribe(payload: Record<string, any>, callback: Reply): { stop: () => void } {
    const request = this.enqueue(payload, callback, true);
    return {
      stop: () => {
        if (this.requests.delete(request.id) && this.socket) this.stopSubscription(this.socket, request);
      }
    };
  }

  // Existing integrations own reconnect timing unless they opt in to protocol readiness.
  onClientReconnected(): void {
    if (this.options.readiness) return;
    const nextId = this.nextId;
    this.requests.forEach((request, id) => {
      if (id >= nextId) return;
      if (request.persistent) {
        // The socket owner calls this after reconnect; the old handle died with its socket.
        request.sent = false;
        request.callback?.(new Error('reconnected'));
      } else {
        this.requests.delete(id);
      }
    });
  }

  private stopSubscription(socket: VdbSocket, { sent, payload }: Request): void {
    if (!sent || !payload.observe || !payload.id || (this.options.readiness && !socket.connected)) return;
    socket.emit('/vdb/request', { i: this.nextId++, p: { 'observe.stop': { h: payload.id } } });
  }

  private enqueue(payload: Record<string, any>, callback: Reply | undefined, persistent: boolean): Request {
    const request = { id: this.nextId++, payload, callback, persistent, sent: false };
    if (!this.options.readiness || (this.state === 'ready' && this.socket?.connected)) {
      if (callback) this.requests.set(request.id, request);
      this.send(request);
    } else if (this.state === 'failed' && !persistent) {
      if (callback) queueMicrotask(() => callback(new Error('ViewDB is not ready')));
    } else {
      this.requests.set(request.id, request);
    }
    return request;
  }

  private send(request: Request): void {
    request.sent = true;
    this.socket!.emit('/vdb/request', { i: request.id, p: request.payload });
  }

  private onResponse = (event: { i: number; p?: unknown; e?: string }): void => {
    if (event.e && !this.options.readiness) throw new Error(event.e);
    const request = this.requests.get(event.i);
    if (!request?.sent) {
      warn('Response for unregistered request', event);
      return;
    }
    if (!request.persistent) this.requests.delete(event.i);
    if (event.e && request.persistent) throw new Error(event.e);
    request.callback?.(event.e ? new Error(event.e) : null, event.p);
  };

  private onConnect = (): void => {
    const timeoutMs = this.options.readiness?.timeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS;
    this.timer = setTimeout(() => {
      this.failReads(new Error('Timed out waiting for ViewDB readiness'), false);
      this.setState('failed');
    }, timeoutMs);
    this.setState('waiting');
  };

  private onReady = (): void => {
    const generation = this.generation;
    // Socket.IO can emit buffered packets before connect. Also let the app's
    // synchronous context-restoration listeners send their packets first.
    queueMicrotask(() => {
      if (generation !== this.generation || !this.socket?.connected || this.state !== 'waiting') return;
      clearTimeout(this.timer);
      this.state = 'ready';
      this.requests.forEach((request, id) => {
        if (generation !== this.generation || request.sent) return;
        if (!request.callback) this.requests.delete(id);
        this.send(request);
      });
      if (generation !== this.generation) return;
      this.options.readiness?.onStateChange?.('ready');
    });
  };

  private onDisconnect = (): void => {
    this.generation++;
    clearTimeout(this.timer);
    this.failReads(new Error('ViewDB connection interrupted'), true);
    this.requests.forEach((request, id) => {
      if (!request.sent) return;
      this.requests.delete(id);
      request.id = this.nextId++;
      request.sent = false;
      this.requests.set(request.id, request);
    });
    this.setState('disconnected');
  };

  private failReads(error: Error, sentOnly: boolean): void {
    this.requests.forEach((request, id) => {
      if (request.persistent || (sentOnly && !request.sent)) return;
      this.requests.delete(id);
      const { callback } = request;
      if (callback) queueMicrotask(() => callback(error));
    });
  }

  private setState(state: VdbReadinessState): void {
    if (state === this.state) return;
    this.state = state;
    this.options.readiness?.onStateChange?.(state);
  }
}

export = Client;
