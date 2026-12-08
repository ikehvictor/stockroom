import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { Health } from "../lib/api";
import { StatusPill } from "./StatusPill";

const health = (o: Partial<Health>): Health => ({ status: "ok", database: "up", redis: "up", time: "", ...o });

describe("StatusPill", () => {
  it("says all services are running when healthy", async () => {
    render(<StatusPill load={async () => health({})} />);
    expect(await screen.findByText("All services running")).toBeInTheDocument();
  });

  it("says when some services are down", async () => {
    render(<StatusPill load={async () => health({ status: "degraded", redis: "down" })} />);
    expect(await screen.findByText("Some services are down")).toBeInTheDocument();
  });

  it("says when the server cannot be reached", async () => {
    render(
      <StatusPill
        load={async () => {
          throw new Error("Failed to fetch");
        }}
      />,
    );
    expect(await screen.findByText("Can't reach the server")).toBeInTheDocument();
  });
});
