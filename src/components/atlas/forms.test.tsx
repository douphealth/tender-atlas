import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./Turnstile", () => ({ TURNSTILE_SITE_KEY: "test", Turnstile: () => null }));
// Both states of the switch are tested, whichever one is set.
const daily = vi.hoisted(() => ({ on: true }));
vi.mock("@/lib/daily-alerts", async (original) => ({ ...(await original<object>()), get DAILY_ALERTS_ON() { return daily.on; } }));
const navigate = vi.fn();
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));

import { AlertForm } from "./AlertForm";
import { SearchForm } from "./SearchForm";

afterEach(() => { cleanup(); daily.on = true; });

describe("alert form", () => {
  it("says what to do next after a sign-up that worked, and empties the field", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ok: true })));
    render(<AlertForm query={{ q: "roads" }} />);
    const field = screen.getByLabelText<HTMLInputElement>("Email for tender alerts");
    fireEvent.change(field, { target: { value: "reader@example.com" } });
    fireEvent.submit(field.form!);
    expect((await screen.findByRole("status")).textContent).toBe("Check your inbox to verify this alert. Nothing is sent until you confirm.");
    expect(field.value).toBe("");
  });
  it.each([
    [new TypeError("Failed to fetch"), "No connection. Check your internet and try again."],
    [new TypeError("Load failed"), "No connection. Check your internet and try again."],
    [new SyntaxError("Unexpected token '<'"), "Alert signup failed."],
    [new Error("Please confirm you are human."), "Please confirm you are human."],
  ])("explains %s in plain words", async (error, words) => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw error; }));
    render(<AlertForm query={{ q: "roads" }} />);
    const field = screen.getByLabelText<HTMLInputElement>("Email for tender alerts");
    fireEvent.change(field, { target: { value: "reader@example.com" } });
    fireEvent.submit(field.form!);
    expect((await screen.findByRole("status")).textContent).toBe(words);
    expect(field.value).toBe("reader@example.com");
  });
});

describe("alert form contents", () => {
  const sentQuery = async (form: HTMLFormElement) => {
    const post = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ ok: true }));
    vi.stubGlobal("fetch", post);
    fireEvent.change(screen.getByLabelText("Email for tender alerts"), { target: { value: "reader@example.com" } });
    fireEvent.submit(form);
    await screen.findByRole("status");
    return JSON.parse(String(post.mock.calls[0]![1].body)).query;
  };
  it("names the search it is for and leaves out what the server does not accept", async () => {
    const { container } = render(<AlertForm query={{ q: "roads", country: "GRC", page: 3, live: true }} />);
    expect(container.textContent).toContain("“roads” · Greece");
    expect(await sentQuery(container.querySelector("form")!)).toEqual({ q: "roads", country: "GRC" });
  });
  it("promises daily emails only when they are sent", async () => {
    const promise = "One email a day when there are new matches";
    const notYet = "Daily emails have not started yet. A confirmed alert will be used when they start.";
    const { container } = render(<AlertForm query={{ q: "roads" }} />);
    expect(container.textContent).toContain(`${promise} for: “roads”. You confirm`);
    expect(container.textContent).not.toContain("not started");
    cleanup();
    daily.on = false;
    const off = render(<AlertForm query={{ q: "roads" }} />).container;
    expect(off.textContent).toContain(`${notYet} This one is for: “roads”. You confirm`);
    expect(off.textContent).not.toContain(promise);
    expect(await sentQuery(off.querySelector("form")!)).toEqual({ q: "roads" });
    expect(screen.getByRole("status").textContent).toBe(`Check your inbox to confirm this alert. ${notYet}`);
  });
  it("asks for keywords and a country where no search stands above it", async () => {
    const { container } = render(<AlertForm query={{ days: 7 }} choose />);
    fireEvent.change(screen.getByLabelText("Keywords for the alert"), { target: { value: " cleaning " } });
    fireEvent.change(screen.getByLabelText("Country for the alert"), { target: { value: "GRC" } });
    expect(await sentQuery(container.querySelector("form")!)).toEqual({ days: 7, q: "cleaning", country: "GRC" });
  });
});

describe("search form", () => {
  it("keeps the filters behind a button that says how many are on", () => {
    const { container } = render(<SearchForm initial={{ q: "roads", country: "GRC", deadline: "7d" }} />);
    const button = screen.getByRole("button", { name: "More filters (2 on)" });
    const filters = container.querySelector("#tender-filters")!;
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(filters.classList.contains("hidden")).toBe(true);
    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(filters.classList.contains("hidden")).toBe(false);
  });
  it("searches with the filters also while they are hidden", () => {
    render(<SearchForm initial={{ q: "roads", country: "GRC", minValueEur: 5000 }} />);
    fireEvent.submit(screen.getByRole("search"));
    expect(navigate).toHaveBeenLastCalledWith({ to: "/tenders", search: expect.objectContaining({ q: "roads", country: "GRC", minValueEur: 5000 }) });
  });
  it("shows no filters and no button on the front page", () => {
    render(<SearchForm compact />);
    expect(screen.queryByRole("button", { name: /filters/ })).toBeNull();
  });
});
