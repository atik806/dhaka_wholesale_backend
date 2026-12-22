import { KEEP_ALIVE_INTERVAL_MS, startKeepAlive } from './keep-alive';

describe('startKeepAlive', () => {
  let timer: NodeJS.Timeout | undefined;
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();
    fetchMock = jest
      .spyOn(global, 'fetch')
      .mockImplementation(() => Promise.resolve(new Response('ok')));
  });

  afterEach(() => {
    if (timer) clearInterval(timer);
    fetchMock.mockRestore();
    jest.useRealTimers();
  });

  it('does nothing without a public URL', () => {
    expect(startKeepAlive('')).toBeUndefined();
    jest.advanceTimersByTime(KEEP_ALIVE_INTERVAL_MS * 3);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('pings the health endpoint every 10 minutes, under the 15-minute limit', () => {
    timer = startKeepAlive('https://api.example.com/');
    expect(KEEP_ALIVE_INTERVAL_MS).toBeLessThan(15 * 60 * 1000);
    jest.advanceTimersByTime(KEEP_ALIVE_INTERVAL_MS * 3);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock).toHaveBeenLastCalledWith(
      'https://api.example.com/api/health',
      expect.anything(),
    );
  });

  it('keeps pinging after a failure', async () => {
    fetchMock.mockRejectedValueOnce(new Error('down'));
    timer = startKeepAlive('https://api.example.com');
    await jest.advanceTimersByTimeAsync(KEEP_ALIVE_INTERVAL_MS * 2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
