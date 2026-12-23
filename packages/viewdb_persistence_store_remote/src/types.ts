/** Minimal socket interface — compatible with socket.io Socket */
export interface VdbSocket {
  connected?: boolean;
  timeout?(ms: number): VdbSocket;
  off?(event: string, callback: (...args: any[]) => void): any;
  emit(event: string, ...args: any[]): any;
  on(event: string, callback: (...args: any[]) => void): any;
}

export type VdbReadinessState = 'disconnected' | 'waiting' | 'ready' | 'failed';

export type VdbReadinessReply = { generation: string } | { error: string } | null;

export interface SocketClientOptions {
  /** Opt in after deploying a server that supports the ViewDB readiness handshake. */
  readiness?: {
    timeoutMs?: number;
    onStateChange?: (state: VdbReadinessState) => void;
  };
}

/** Client interface for request/response and subscriptions (rr_client, rest_client) */
export interface VdbClient {
  request(payload: Record<string, any>, callback?: (err: Error | null, result?: any) => void): void;
  subscribe(payload: Record<string, any>, callback: (err: Error | null, result?: any) => void): void;
}
