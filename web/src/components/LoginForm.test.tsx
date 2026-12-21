import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ApiError, type Session } from "../lib/api";
import { LoginForm } from "./LoginForm";

const session: Session = {
  token: "t",
  user: { id: "u1", companyId: "c1", name: "Test Admin", login: "test-admin", role: "ADMINISTRATOR", siteIds: [],sites: [] },
};

function fill(loginName: string, password: string) {
  fireEvent.change(screen.getByLabelText("Login"), { target: { value: loginName } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: password } });
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
}

describe("LoginForm", () => {
  it("signs in with the trimmed login and the password", async () => {
    const login = vi.fn().mockResolvedValue(session);
    const onSignedIn = vi.fn();
    render(<LoginForm onSignedIn={onSignedIn} login={login} />);
    fill("  test-admin ", "secret-pass");
    await vi.waitFor(() => expect(onSignedIn).toHaveBeenCalledWith(session));
    expect(login).toHaveBeenCalledWith("test-admin", "secret-pass");
  });

  it("asks for both fields before calling the API", () => {
    const login = vi.fn();
    render(<LoginForm onSignedIn={vi.fn()} login={login} />);
    fill("", "");
    expect(screen.getByRole("alert")).toHaveTextContent("Enter your login and password.");
    expect(login).not.toHaveBeenCalled();
  });

  it("says plainly when the login or password is wrong, and allows another try", async () => {
    const login = vi.fn().mockRejectedValue(new ApiError(401, "invalid_credentials", "Invalid login or password"));
    render(<LoginForm onSignedIn={vi.fn()} login={login} />);
    fill("test-admin", "wrong");
    expect(await screen.findByRole("alert")).toHaveTextContent("That login or password is not right.");
    expect(screen.getByRole("button", { name: "Sign in" })).toBeEnabled();
  });

  it("explains rate limiting and network failures", async () => {
    const login = vi.fn().mockRejectedValueOnce(new ApiError(429, "rate_limited", "x"));
    render(<LoginForm onSignedIn={vi.fn()} login={login} />);
    fill("a", "b");
    expect(await screen.findByRole("alert")).toHaveTextContent("Too many tries");

    login.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await vi.waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Can't reach StockRoom"));
  });

  it("shows and hides the password", () => {
    render(<LoginForm onSignedIn={vi.fn()} login={vi.fn()} />);
    const input = screen.getByLabelText("Password");
    expect(input).toHaveAttribute("type", "password");
    fireEvent.click(screen.getByRole("button", { name: "Show password" }));
    expect(input).toHaveAttribute("type", "text");
    fireEvent.click(screen.getByRole("button", { name: "Hide password" }));
    expect(input).toHaveAttribute("type", "password");
  });

  it("warns when Caps Lock is on", () => {
    render(<LoginForm onSignedIn={vi.fn()} login={vi.fn()} />);
    const input = screen.getByLabelText("Password");
    fireEvent.keyDown(input, { key: "A", modifierCapsLock: true });
    expect(screen.getByText("Caps Lock is on.")).toBeInTheDocument();
    fireEvent.blur(input);
    expect(screen.queryByText("Caps Lock is on.")).not.toBeInTheDocument();
  });
});
