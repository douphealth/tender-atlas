import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./Turnstile", () => ({ TURNSTILE_SITE_KEY: "test", Turnstile: () => null }));
const navigate = vi.fn();
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));

import { AlertForm } from "./AlertForm";
import { SearchForm } from "./SearchForm";

afterEach(cleanup);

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
