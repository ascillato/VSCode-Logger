import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerMessageHandlers } from '../../media/loggerPanel/messaging.js';

describe('logger panel messaging', () => {
  let messageHandler: ((event: { data: unknown }) => void) | null = null;

  beforeEach(() => {
    messageHandler = null;
    globalThis.window = {
      addEventListener: vi.fn((eventName: string, handler: (event: { data: unknown }) => void) => {
        if (eventName === 'message') {
          messageHandler = handler;
        }
      }),
    };
  });

  afterEach(() => {
    delete (globalThis as { window?: Window }).window;
  });

  it('routes reconnect errors through the connection-loss handler while connecting', () => {
    const state = { isLiveLog: true, connectionState: 'connecting' };
    const setSecondaryStatus = vi.fn();
    const updateStatus = vi.fn();
    const handleConnectionLoss = vi.fn();

    registerMessageHandlers({
      state,
      elements: {},
      handlers: {
        setSecondaryStatus,
        updateStatus,
        handleConnectionLoss,
      },
      setToggleState: vi.fn(),
      isDefaultLogCommandMessage: vi.fn(() => false),
    });

    if (!messageHandler) {
      throw new Error('Message handler was not registered.');
    }

    messageHandler({ data: { type: 'error', message: 'Handshake timeout' } });

    expect(handleConnectionLoss).toHaveBeenCalledWith('Handshake timeout');
    expect(updateStatus).not.toHaveBeenCalled();
    expect(setSecondaryStatus).not.toHaveBeenCalled();
  });

  it.each([true, false])('restores auto-reconnect to %s on connection', (enabled) => {
    const state = { autoReconnectEnabled: enabled, autoReconnectSuspended: false };
    const autoReconnectToggle = { disabled: false };
    const setToggleState = vi.fn();
    const handleHostKeyMismatch = vi.fn();

    registerMessageHandlers({
      state,
      elements: { autoReconnectToggle },
      handlers: { handleHostKeyMismatch, handleStatusMessage: vi.fn() },
      setToggleState,
      isDefaultLogCommandMessage: vi.fn(),
    });

    if (!messageHandler) {
      throw new Error('Message handler was not registered.');
    }

    messageHandler({ data: { type: 'hostKeyMismatch', expected: 'old', received: 'new' } });
    expect(handleHostKeyMismatch).toHaveBeenCalledWith('old', 'new');
    expect(state.autoReconnectEnabled).toBe(enabled);
    expect(state.autoReconnectSuspended).toBe(true);
    expect(autoReconnectToggle.disabled).toBe(true);
    expect(setToggleState).toHaveBeenLastCalledWith(autoReconnectToggle, false);

    messageHandler({ data: { type: 'status', message: 'Connected to bastion. Tunneling ...' } });
    expect(autoReconnectToggle.disabled).toBe(true);

    messageHandler({ data: { type: 'sessionConnected' } });
    expect(state.autoReconnectSuspended).toBe(false);
    expect(autoReconnectToggle.disabled).toBe(false);
    expect(setToggleState).toHaveBeenLastCalledWith(autoReconnectToggle, enabled);
  });
});
