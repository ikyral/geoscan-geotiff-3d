import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Toasts } from "../components/Toasts";

describe("Toasts", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("hides a toast after a while, but not while the pointer or focus is on it", () => {
    const onDismiss = vi.fn();
    render(<Toasts toasts={[{ id: 1, text: "Слой «a.tif» удалён" }]} onDismiss={onDismiss} />);
    const toast = screen.getByText("Слой «a.tif» удалён").parentElement!;

    fireEvent.mouseEnter(toast);
    act(() => vi.advanceTimersByTime(20_000));
    expect(onDismiss).not.toHaveBeenCalled();

    fireEvent.mouseLeave(toast);
    fireEvent.focus(screen.getByRole("button", { name: "Закрыть уведомление" }));
    act(() => vi.advanceTimersByTime(20_000));
    expect(onDismiss).not.toHaveBeenCalled();

    fireEvent.blur(screen.getByRole("button", { name: "Закрыть уведомление" }));
    act(() => vi.advanceTimersByTime(6_000));
    expect(onDismiss).toHaveBeenCalledWith(1);
  });
});
