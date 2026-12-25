import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface ClientOptions {
  realtime: { reconnectAfterMs: (tries: number) => number };
}
type Handler = (message: { event: string }) => void;
interface FakeChannel {
  topic: string;
  options: unknown;
  send: Handler;
  status: (status: string) => void;
  tornDown: boolean;
}

const fake = vi.hoisted(() => ({
  clients: [] as { url: string; channels: unknown[]; options: ClientOptions }[],
  channels: [] as unknown[],
  leave: "ok" as string,
}));

vi.mock("@/lib/env", () => ({
  serverEnv: () => ({ SUPABASE_URL: "http://gateway:8000", SUPABASE_SERVICE_ROLE_KEY: "key" }),
}));
vi.mock("@supabase/supabase-js", () => ({
  createClient: (url: string, _key: string, options: ClientOptions) => {
    const client = {
      url,
      options,
      channels: [] as unknown[],
      channel: (topic: string, options: unknown) => {
        const channel = {
          topic,
          options,
          tornDown: false,
          send: () => {},
          status: () => {},
          on(_type: string, _filter: unknown, handler: Handler) {
            this.send = handler as never;
            return this;
          },
          subscribe(handler: (status: string) => void) {
            this.status = handler as never;
            return this;
          },
          teardown() {
            this.tornDown = true;
          },
        };
        client.channels.push(channel);
        fake.channels.push(channel);
        return channel;
      },
      removeChannel: async () => fake.leave,
    };
    fake.clients.push(client);
    return client;
  },
}));

const channels = fake.channels as FakeChannel[];
let signals: typeof import("./signals");

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  fake.clients.length = 0;
  fake.channels.length = 0;
  fake.leave = "ok";
  signals = await import("./signals");
});

afterEach(() => {
  vi.useRealTimers();
});

describe("subscribeToArrivals", () => {
  it("shares one private channel between every wait on an endpoint", () => {
    const [first, second] = [vi.fn(), vi.fn()];
    const wait = signals.subscribeToArrivals("e1", first);
    signals.subscribeToArrivals("e1", second);
    expect(channels).toHaveLength(1);
    expect(channels[0]).toMatchObject({
      topic: "endpoint:e1",
      options: { config: { private: true } },
    });
    // The private network's address, never the public one.
    expect(fake.clients[0]!.url).toBe("http://gateway:8000");

    expect(wait.live()).toBe(false);
    channels[0]!.status("SUBSCRIBED");
    expect(wait.live()).toBe(true);
    // Joining is a signal: whatever came before it sent none here.
    expect(first).toHaveBeenLastCalledWith("look");

    channels[0]!.send({ event: "request_created" });
    channels[0]!.send({ event: "endpoint_deleted" });
    channels[0]!.send({ event: "something_else" });
    for (const listener of [first, second]) {
      expect(listener.mock.calls.map(([signal]) => signal)).toEqual(["look", "look", "gone"]);
    }
  });

  it("spreads its topics over sockets that come back after the browsers do", () => {
    for (let i = 0; i < 60; i++) signals.subscribeToArrivals(`e${i}`, () => {});
    expect(fake.clients.map((client) => client.channels.length)).toEqual([25, 25, 10]);
    const { reconnectAfterMs } = fake.clients[0]!.options.realtime;
    const delays = (tries: number) => Array.from({ length: 200 }, () => reconnectAfterMs(tries));
    expect(Math.min(...delays(2))).toBeGreaterThanOrEqual(6_000);
    expect(Math.max(...delays(2)) - Math.min(...delays(2))).toBeGreaterThan(5_000);
    expect(Math.max(...delays(1), ...delays(9))).toBeLessThanOrEqual(16_000);
  });

  it("keeps the channel between one call and the next, and leaves it after", async () => {
    signals.subscribeToArrivals("e1", () => {}).close();
    await vi.advanceTimersByTimeAsync(5_000);
    const next = signals.subscribeToArrivals("e1", () => {});
    await vi.advanceTimersByTimeAsync(20_000);
    expect(channels).toHaveLength(1);
    expect(signals.signalStats().topics).toBe(1);

    next.close();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(signals.signalStats()).toEqual({ sockets: 0, topics: 0, live: 0 });
  });

  it("wakes its waits when the channel drops and again when it is back", () => {
    const listener = vi.fn();
    const wait = signals.subscribeToArrivals("e1", listener);
    channels[0]!.status("SUBSCRIBED");
    channels[0]!.status("CHANNEL_ERROR");
    expect(wait.live()).toBe(false);
    channels[0]!.status("SUBSCRIBED");
    expect(wait.live()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("joins again after the server closed the channel, with the same waits", async () => {
    const listener = vi.fn();
    const wait = signals.subscribeToArrivals("e1", listener);
    channels[0]!.status("SUBSCRIBED");
    fake.leave = "timed out";
    channels[0]!.status("CLOSED");
    await vi.advanceTimersByTimeAsync(4_000);
    expect(channels).toHaveLength(2);
    // Else the client would hand the old channel out again.
    expect(channels[0]!.tornDown).toBe(true);
    channels[1]!.status("SUBSCRIBED");
    expect(wait.live()).toBe(true);
    listener.mockClear();
    channels[1]!.send({ event: "request_created" });
    expect(listener).toHaveBeenCalledExactlyOnceWith("look");
  });
});
