import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { BatchReplayModal } from "./BatchReplayModal";
import { DlqConsolePage } from "./DlqConsolePage";
import type { DlqDeliveryItem } from "./dlqClient";

const KEY = "wh_live_test_key";

function item(n: number, overrides: Partial<DlqDeliveryItem> = {}): DlqDeliveryItem {
  return {
    deliveryId: String(100 + n),
    eventId: "7", // same event fanned out to several destinations
    destinationId: String(n),
    destinationUrl: `https://dest${n}.example.com/hook`,
    eventType: "invoice.paid",
    providerEventId: `evt_${n}`,
    state: "DEAD_LETTERED",
    attemptCount: 3,
    lastHttpStatus: 503,
    lastError: "HTTP 503",
    deadLetteredAt: "2026-12-01T10:00:00.000Z",
    receivedAt: "2026-12-01T09:59:00.000Z",
    ...overrides,
  };
}

type Handler = (url: URL, init: RequestInit | undefined) => Response | Promise<Response>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** Fake API. Unhandled routes fail the test loudly. */
function mockApi(routes: Record<string, Handler>) {
  const calls: Array<{ method: string; path: string; init?: RequestInit }> = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    calls.push({ method, path: url.pathname + url.search, init });
    const key = `${method} ${url.pathname}`;
    const handler =
      routes[key] ?? Object.entries(routes).find(([k]) => new RegExp(`^${k}$`).test(key))?.[1];
    if (!handler) throw new Error(`Unmocked request: ${key}`);
    return handler(url, init);
  });
  vi.stubGlobal("fetch", fetchMock);
  const count = (method: string, path: string) =>
    calls.filter((c) => c.method === method && c.path.startsWith(path)).length;
  /** List requests whose event_type filter is exactly `eventType`. */
  const listsFor = (eventType: string) =>
    calls.filter(
      (c) =>
        c.method === "GET" &&
        c.path.startsWith("/v1/events?") &&
        new URL(c.path, "http://x").searchParams.get("event_type") === eventType
    ).length;
  return { calls, count, listsFor };
}

const detailFor = (deliveryId: string) => ({
  eventId: "7",
  deliveryId,
  eventType: "invoice.paid",
  providerEventId: `evt_for_${deliveryId}`,
  receivedAt: "2026-12-01T09:59:00.000Z",
  requestHeaders: { "content-type": "application/json" },
  rawBody: '{"id":"evt"}',
  payloadJson: { id: "evt" },
  attempts: [],
});

describe("sign in", () => {
  it("rejects a bad key and accepts a good one, keeping it for this tab only", async () => {
    mockApi({
      "GET /v1/events": (_url, init) => {
        const auth = new Headers(init?.headers).get("authorization");
        return auth === `Bearer ${KEY}`
          ? json({ items: [item(1)], totalEstimate: 1 })
          : json({ error: "UNAUTHORIZED" }, 401);
      },
    });
    const user = userEvent.setup();
    render(<App />);

    await user.type(screen.getByLabelText("Workspace API key"), "wh_live_wrong");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("wasn't accepted");

    await user.clear(screen.getByLabelText("Workspace API key"));
    await user.type(screen.getByLabelText("Workspace API key"), KEY);
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    expect(await screen.findByText("https://dest1.example.com/hook")).toBeInTheDocument();
    expect(sessionStorage.getItem("dlq-console.apiKey")).toBe(KEY);
    expect(localStorage.length).toBe(0);

    await user.click(screen.getByRole("button", { name: "Sign out" }));
    expect(screen.getByLabelText("Workspace API key")).toBeInTheDocument();
    expect(sessionStorage.getItem("dlq-console.apiKey")).toBeNull();
  });

  it("explains when the API can't be reached", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    const user = userEvent.setup();
    render(<App />);
    await user.type(screen.getByLabelText("Workspace API key"), KEY);
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't reach the API");
  });
});

describe("DLQ console", () => {
  it("inspects the delivery that was clicked, not the event's first delivery", async () => {
    const api = mockApi({
      "GET /v1/events": () => json({ items: [item(1), item(2)], totalEstimate: 2 }),
      "GET /v1/events/7": (url) => json(detailFor(url.searchParams.get("delivery_id")!)),
    });
    const user = userEvent.setup();
    render(<DlqConsolePage apiBaseUrl="" apiKey={KEY} />);

    const row = (await screen.findByText("https://dest2.example.com/hook")).closest("tr")!;
    await user.click(within(row).getByRole("button", { name: "Inspect" }));

    const drawer = await screen.findByRole("complementary", { name: "Webhook Event Inspector" });
    expect(await within(drawer).findByText("evt_for_102")).toBeInTheDocument();
    expect(api.calls.some((c) => c.path === "/v1/events/7?delivery_id=102")).toBe(true);
  });

  it("sends Replay without a JSON content type (the API rejects an empty JSON body)", async () => {
    const api = mockApi({
      "GET /v1/events": () => json({ items: [item(1)], totalEstimate: 1 }),
      "POST /v1/deliveries/101/replay": () => json({ deliveryId: "101", state: "REPLAY_QUEUED" }, 202),
    });
    const user = userEvent.setup();
    render(<DlqConsolePage apiBaseUrl="" apiKey={KEY} />);

    await user.click(await screen.findByRole("button", { name: "Replay" }));
    await waitFor(() => expect(api.count("POST", "/v1/deliveries/101/replay")).toBe(1));
    const replay = api.calls.find((c) => c.method === "POST")!;
    expect(new Headers(replay.init?.headers).has("content-type")).toBe(false);
  });

  it("shows an error when a replay from the table fails", async () => {
    mockApi({
      "GET /v1/events": () => json({ items: [item(1)], totalEstimate: 1 }),
      "POST /v1/deliveries/101/replay": () => json({ error: "DELIVERY_NOT_REPLAYABLE" }, 409),
    });
    const user = userEvent.setup();
    render(<DlqConsolePage apiBaseUrl="" apiKey={KEY} />);

    await user.click(await screen.findByRole("button", { name: "Replay" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Replay failed (409)");
  });

  it("ignores a slow response for an older filter", async () => {
    let releaseSlow: () => void = () => {};
    const api = mockApi({
      "GET /v1/events": (url) => {
        const filter = url.searchParams.get("event_type");
        if (filter === "i") {
          // The response for the first keystroke arrives last.
          return new Promise<Response>((resolve) => {
            releaseSlow = () =>
              resolve(json({ items: [item(9, { destinationUrl: "https://stale.example.com" })], totalEstimate: 1 }));
          });
        }
        if (filter === "in") {
          return json({ items: [item(1, { destinationUrl: "https://fresh.example.com" })], totalEstimate: 1 });
        }
        return json({ items: [], totalEstimate: 0 });
      },
    });
    const user = userEvent.setup();
    render(<DlqConsolePage apiBaseUrl="" apiKey={KEY} />);

    const filter = await screen.findByPlaceholderText(/Filter event type/);
    // Pause past the debounce between keys, so "i" and "in" are both requested.
    await user.type(filter, "i");
    await waitFor(() => expect(api.listsFor("i")).toBe(1));
    await user.type(filter, "n");
    expect(await screen.findByText("https://fresh.example.com")).toBeInTheDocument();

    await act(async () => releaseSlow());
    expect(screen.queryByText("https://stale.example.com")).not.toBeInTheDocument();
    expect(screen.getByText("https://fresh.example.com")).toBeInTheDocument();
  });

  it("sends one request after typing stops, not one per keystroke", async () => {
    const api = mockApi({ "GET /v1/events": () => json({ items: [item(1)], totalEstimate: 1 }) });
    const user = userEvent.setup();
    render(<DlqConsolePage apiBaseUrl="" apiKey={KEY} />);

    await user.type(await screen.findByPlaceholderText(/Filter event type/), "invoice.paid");
    await waitFor(() => expect(api.listsFor("invoice.paid")).toBe(1));
    const filtered = api.calls.filter((c) => c.path.includes("event_type="));
    expect(filtered.map((c) => new URL(c.path, "http://x").searchParams.get("event_type"))).toEqual([
      "invoice.paid",
    ]);
  });

  it("applies the filter immediately on Enter", async () => {
    const api = mockApi({ "GET /v1/events": () => json({ items: [item(1)], totalEstimate: 1 }) });
    const user = userEvent.setup();
    render(<DlqConsolePage apiBaseUrl="" apiKey={KEY} />);
    const filter = await screen.findByPlaceholderText(/Filter event type/);
    await user.type(filter, "charge{Enter}");
    expect(api.listsFor("charge")).toBe(1);
  });

  it("batch-replays what's typed, even when clicked before the debounce fires", async () => {
    let batchBody: { eventType?: string } = {};
    mockApi({
      "GET /v1/events": () => json({ items: [item(1)], totalEstimate: 1 }),
      "POST /v1/replays/batch": (_url, init) => {
        batchBody = JSON.parse(String(init?.body));
        return json({ batchId: "9", requestedCount: 1, paceDelayMs: 50 }, 202);
      },
      "GET /v1/replays/9": () =>
        json({ batchId: "9", requestedCount: 1, completedCount: 0, createdAt: "2026-12-01T10:00:00Z" }),
    });
    const user = userEvent.setup();
    render(<DlqConsolePage apiBaseUrl="" apiKey={KEY} />);

    await user.type(await screen.findByPlaceholderText(/Filter event type/), "invoice");
    // No waiting: click straight away, inside the debounce window.
    await user.click(screen.getByRole("button", { name: "Batch Replay Matching Filter" }));
    await user.click(screen.getByRole("button", { name: "Start Paced Replay" }));
    await screen.findByText(/Batch #9/);
    expect(batchBody.eventType).toBe("invoice");
  });

  it("refreshes the list once when a batch replay completes (it used to loop forever)", async () => {
    const api = mockApi({
      "GET /v1/events": () => json({ items: [item(1), item(2)], totalEstimate: 2 }),
      "POST /v1/replays/batch": () => json({ batchId: "55", requestedCount: 2, paceDelayMs: 50 }, 202),
      "GET /v1/replays/55": () =>
        json({ batchId: "55", requestedCount: 2, completedCount: 2, createdAt: "2026-12-01T10:00:00Z" }),
    });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<DlqConsolePage apiBaseUrl="" apiKey={KEY} />);
      await user.click(await screen.findByRole("button", { name: "Batch Replay Matching Filter" }));
      await user.click(screen.getByRole("button", { name: "Start Paced Replay" }));
      await screen.findByText(/Batch #55/);

      const listsBefore = api.count("GET", "/v1/events?");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(await screen.findByText(/100%/)).toBeInTheDocument();
      expect(api.count("GET", "/v1/events?") - listsBefore).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("batch replay modal", () => {
  it("stops and explains when nothing matched, instead of polling forever", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const poll = vi.fn();
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      render(
        <BatchReplayModal
          isOpen
          mode="filtered"
          selectedIds={[]}
          filters={{}}
          onClose={() => {}}
          onSubmitBatch={async () => ({ batchId: "1", requestedCount: 0, paceDelayMs: 50 })}
          onPollBatch={poll}
          onBatchComplete={async () => {}}
        />
      );
      await user.click(screen.getByRole("button", { name: "Start Paced Replay" }));
      expect(await screen.findByText(/nothing was replayed/)).toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(poll).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops polling after repeated failures and says so", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const poll = vi.fn(async () => {
        throw new Error("Batch status check failed (503)");
      });
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      render(
        <BatchReplayModal
          isOpen
          mode="filtered"
          selectedIds={[]}
          filters={{}}
          onClose={() => {}}
          onSubmitBatch={async () => ({ batchId: "2", requestedCount: 4, paceDelayMs: 50 })}
          onPollBatch={poll}
          onBatchComplete={async () => {}}
        />
      );
      await user.click(screen.getByRole("button", { name: "Start Paced Replay" }));
      // Step the clock so React re-renders (and schedules the next poll) between failures.
      for (let i = 0; i < 20; i++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1_500);
        });
      }
      expect(await screen.findByRole("alert")).toHaveTextContent("Lost contact with the server");
      expect(poll).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });
});
