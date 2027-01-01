/**
 * Minimal type declarations for the ssh2 package used by the extension.
 *
 * @copyright Copyright (c) 2025-2027 A. Scillato
 * @packageDocumentation
 */

declare module 'ssh2' {
  import { EventEmitter } from 'events';

  export const utils: {
    parseKey(data: string | Buffer, passphrase?: string | Buffer): unknown;
    generateKeyPairSync(
      keyType: string,
      options?: { bits?: number; passphrase?: string; cipher?: string; rounds?: number }
    ): { private: string; public: string };
  };

  export interface ConnectConfig {
    host: string;
    port?: number;
    username: string;
    password?: string;
    privateKey?: string | Buffer;
    passphrase?: string;
    keepaliveInterval?: number;
    keepaliveCountMax?: number;
    hostHash?: string;
    hostVerifier?: (key: string | Buffer) => boolean;
    algorithms?: { kex?: string[] | { remove: string[] }; serverHostKey?: { remove: RegExp } };
  }

  export interface ClientChannel extends EventEmitter {
    on(event: 'data', listener: (data: Buffer) => void): this;
    on(event: 'exit', listener: (code: number | null, signal: string | null) => void): this;
    on(event: 'close', listener: () => void): this;
    stderr: EventEmitter & { on(event: 'data', listener: (data: Buffer) => void): this };
    write(data: string | Buffer): void;
    end(): void;
    close(): void;
    setWindow(rows: number, cols: number, height: number, width: number): void;
  }

  export interface SFTPWrapper {
    fastPut(localPath: string, remotePath: string, callback: (err?: Error) => void): void;
    end(): void;
  }

  export class Client extends EventEmitter {
    on(
      event: 'handshake',
      listener: (result: { kex: string; serverHostKey: string }) => void
    ): this;
    on(event: 'publicKeyAuthentication', listener: (algorithm: string) => void): this;
    on(event: 'ready', listener: () => void): this;
    on(event: 'error', listener: (err: Error) => void): this;
    on(event: 'close', listener: () => void): this;
    connect(config: ConnectConfig): this;
    shell(
      options: { term: string; cols: number; rows: number },
      callback: (err: Error | undefined, stream: ClientChannel) => void
    ): void;
    exec(command: string, callback: (err: Error | undefined, stream: ClientChannel) => void): void;
    sftp(callback: (err: Error | undefined, sftp: SFTPWrapper) => void): void;
    end(): void;
  }
}
