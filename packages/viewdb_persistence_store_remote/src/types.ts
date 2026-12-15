/** Minimal socket interface — compatible with socket.io Socket */
export interface VdbSocket {
  connected?: boolean;
  off?(event: string, callback: (...args: any[]) => void): any;
  emit(event: string, ...args: any[]): any;
  on(event: string, callback: (...args: any[]) => void): any;
}

export type VdbReadinessState = 'disconnected' | 'waiting' | 'ready' | 'failed';

export interface SocketClientOptions {
  /** Opt in only when the server supports /vdb/ready. Otherwise the caller owns reconnect timing. */
  readiness?: {
    /** Time to wait after transport connect. Defaults to 15 seconds. */
    timeoutMs?: number;
    /** After 'failed', reconnect the socket to retry. Active subscriptions are retained. */
    onStateChange?: (state: VdbReadinessState) => void;
  };
}

/** Client interface for request/response and subscriptions (rr_client, rest_client) */
export interface VdbClient {
  request(payload: Record<string, any>, callback?: (err: Error | null, result?: any) => void): void;
  subscribe(payload: Record<string, any>, callback: (err: Error | null, result?: any) => void): void;
}
