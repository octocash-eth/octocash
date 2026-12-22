import { screen, within } from "@testing-library/react";
import { renderWithWallet as render } from "test/test-helpers";
import type { Address } from "viem";
import { describe, expect, test, vi } from "vitest";
import * as spendable from "~/hooks/use-spendable-accounts";
import Dashboard, { meta } from "./route";

// Mock hooks
const mockUseConnectedAddresses = vi.fn();

vi.mock("~/hooks/use-connected-addresses", () => ({
  useConnectedAddresses: () => mockUseConnectedAddresses(),
}));

// Mock react-router
vi.mock("~/components/run/run-bar", () => ({ RunBar: () => null }));
vi.mock("react-router", () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a>,
  useLocation: () => ({ pathname: "/wallet/dashboard" }),
}));

// Mock components
vi.mock("~/components/site", () => ({
  SiteHeader: () => <header data-testid="site-header">Site Header</header>,
}));
vi.mock("~/components/site/gated-connect-button", () => ({
  GatedConnectButton: () => (
    <button data-testid="gated-connect-button" type="button">
      Connect Wallet
    </button>
  ),
}));

vi.mock("~/components/dashboard/token-workspace", () => ({
  TokenWorkspace: ({ addresses }: { addresses: Address[] }) => (
    <div data-testid="wallet-table">Wallet Table - {addresses.length} address(es)</div>
  ),
}));

// Mock icons
vi.mock("lucide-react", () => ({
  TriangleAlert: () => null,
}));

// Mock meta utilities
vi.mock("~/utils/meta", () => ({
  generateMeta: vi.fn(() => [
    { title: "Dashboard" },
    { name: "description", content: "View and manage your tokens across multiple chains" },
    { name: "robots", content: "noindex" },
  ]),
}));

describe("Dashboard route - meta function", () => {
  test("returns meta tags with noIndex", () => {
    const result = meta();

    expect(result).toEqual([
      { title: "Dashboard" },
      { name: "description", content: "View and manage your tokens across multiple chains" },
      { name: "robots", content: "noindex" },
    ]);
  });
});

describe("Dashboard component - Empty state", () => {
  test("renders without crashing when no addresses connected", () => {
    mockUseConnectedAddresses.mockReturnValue([]);

    render(<Dashboard />);

    expect(screen.getByTestId("site-header")).toBeInTheDocument();
  });

  test("shows empty state when no addresses connected", () => {
    mockUseConnectedAddresses.mockReturnValue([]);

    render(<Dashboard />);

    expect(screen.getByText("Where are your tokens hiding?")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Octo looks through 8 chains and brings everything you own into one list. You pick what to consolidate.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("img", { name: /^Ethereum, .*Linea/ })).toBeInTheDocument();
  });

  test("empty state shows gated connect button", () => {
    mockUseConnectedAddresses.mockReturnValue([]);

    render(<Dashboard />);

    expect(screen.getByTestId("gated-connect-button")).toBeInTheDocument();
  });

  test("does not show wallet table when no addresses connected", () => {
    mockUseConnectedAddresses.mockReturnValue([]);

    render(<Dashboard />);

    expect(screen.queryByTestId("wallet-table")).not.toBeInTheDocument();
  });
});

describe("Dashboard component - With connected addresses", () => {
  const mockAddresses: Address[] = [
    "0x1234567890123456789012345678901234567890",
    "0x0987654321098765432109876543210987654321",
  ];

  test("renders wallet table when addresses are connected", () => {
    mockUseConnectedAddresses.mockReturnValue(mockAddresses);

    render(<Dashboard />);

    expect(screen.getByTestId("wallet-table")).toBeInTheDocument();
    expect(screen.getByText(/2 address\(es\)/)).toBeInTheDocument();
  });

  test("does not show empty state when addresses are connected", () => {
    mockUseConnectedAddresses.mockReturnValue(mockAddresses);

    render(<Dashboard />);

    expect(screen.queryByText("Where are your tokens hiding?")).not.toBeInTheDocument();
    expect(screen.queryByTestId("gated-connect-button")).not.toBeInTheDocument();
  });

  test("passes connected addresses to wallet table", () => {
    mockUseConnectedAddresses.mockReturnValue(mockAddresses);

    render(<Dashboard />);

    const walletTable = screen.getByTestId("wallet-table");
    expect(walletTable).toHaveTextContent("Wallet Table - 2 address(es)");
  });

  test("renders with single connected address", () => {
    const singleAddress: Address[] = ["0x1234567890123456789012345678901234567890"];
    mockUseConnectedAddresses.mockReturnValue(singleAddress);

    render(<Dashboard />);

    expect(screen.getByTestId("wallet-table")).toBeInTheDocument();
    expect(screen.getByText(/1 address\(es\)/)).toBeInTheDocument();
  });

  test("renders with multiple connected addresses", () => {
    const multipleAddresses: Address[] = [
      "0x1234567890123456789012345678901234567890",
      "0x0987654321098765432109876543210987654321",
      "0xabcdef0123456789abcdef0123456789abcdef01",
    ];
    mockUseConnectedAddresses.mockReturnValue(multipleAddresses);

    render(<Dashboard />);

    expect(screen.getByTestId("wallet-table")).toBeInTheDocument();
    expect(screen.getByText(/3 address\(es\)/)).toBeInTheDocument();
  });
});

describe("Dashboard component - Layout", () => {
  test("the sea is behind the page, for the light and the dark theme, and says nothing", () => {
    mockUseConnectedAddresses.mockReturnValue([]);

    const { container } = render(<Dashboard />);

    const sources = [...container.querySelectorAll("[aria-hidden] img")].map((image) => image.getAttribute("src"));
    expect(sources).toEqual(["/decorations/background-ocean-light.svg", "/decorations/background-ocean-dark.svg"]);
    // The footer of the homepage is the floor.
    expect(within(screen.getByRole("contentinfo")).getByRole("link", { name: "Terms of Service" })).toBeInTheDocument();
  });

  test("site header is always rendered", () => {
    mockUseConnectedAddresses.mockReturnValue([]);

    render(<Dashboard />);

    expect(screen.getByTestId("site-header")).toBeInTheDocument();
  });

  test("wallet table container has correct max width when addresses connected", () => {
    const mockAddresses: Address[] = ["0x1234567890123456789012345678901234567890"];
    mockUseConnectedAddresses.mockReturnValue(mockAddresses);

    const { container } = render(<Dashboard />);

    const maxWidthDiv = container.querySelector(".max-w-7xl");
    expect(maxWidthDiv).toBeInTheDocument();
    expect(maxWidthDiv).toHaveClass("mx-auto");
  });
});

describe("Dashboard component - State transitions", () => {
  test("switches from empty state to wallet table when addresses are connected", () => {
    mockUseConnectedAddresses.mockReturnValue([]);

    const { rerender } = render(<Dashboard />);

    // Initially empty
    expect(screen.getByText("Where are your tokens hiding?")).toBeInTheDocument();
    expect(screen.queryByTestId("wallet-table")).not.toBeInTheDocument();

    // Connect addresses
    const mockAddresses: Address[] = ["0x1234567890123456789012345678901234567890"];
    mockUseConnectedAddresses.mockReturnValue(mockAddresses);
    rerender(<Dashboard />);

    // Now shows wallet table
    expect(screen.queryByText("Where are your tokens hiding?")).not.toBeInTheDocument();
    expect(screen.getByTestId("wallet-table")).toBeInTheDocument();
  });

  test("switches from wallet table to empty state when addresses are disconnected", () => {
    const mockAddresses: Address[] = ["0x1234567890123456789012345678901234567890"];
    mockUseConnectedAddresses.mockReturnValue(mockAddresses);

    const { rerender } = render(<Dashboard />);

    // Initially shows wallet table
    expect(screen.getByTestId("wallet-table")).toBeInTheDocument();
    expect(screen.queryByText("Where are your tokens hiding?")).not.toBeInTheDocument();

    // Disconnect addresses
    mockUseConnectedAddresses.mockReturnValue([]);
    rerender(<Dashboard />);

    // Now shows empty state
    expect(screen.getByText("Where are your tokens hiding?")).toBeInTheDocument();
    expect(screen.queryByTestId("wallet-table")).not.toBeInTheDocument();
  });
});

describe("Dashboard component - Edge cases", () => {
  test("handles empty array of addresses", () => {
    mockUseConnectedAddresses.mockReturnValue([]);

    render(<Dashboard />);

    expect(screen.getByText("Where are your tokens hiding?")).toBeInTheDocument();
  });

  test("renders correctly with very long address array", () => {
    const manyAddresses: Address[] = Array.from(
      { length: 50 },
      (_, i) => `0x${i.toString().padStart(40, "0")}` as Address,
    );
    mockUseConnectedAddresses.mockReturnValue(manyAddresses);

    render(<Dashboard />);

    expect(screen.getByTestId("wallet-table")).toBeInTheDocument();
    expect(screen.getByText(/50 address\(es\)/)).toBeInTheDocument();
  });
});

describe("Dashboard component - a network that doesn't answer for a Safe", () => {
  const TEXT = "We couldn't check your Safes on every network.";
  const state = { safeStatus: "ready" as spendable.SafesStatus, hasUncheckedSafes: false, isCheckingSafes: false };
  const real = spendable.useSpendableAccounts;

  test("shows it, and tells screen readers in a region that was there before", () => {
    mockUseConnectedAddresses.mockReturnValue(["0x1234567890123456789012345678901234567890"]);
    const spy = vi.spyOn(spendable, "useSpendableAccounts").mockImplementation(() => ({ ...real(), ...state }));
    const { rerender } = render(<Dashboard />);
    const region = screen.getByRole("status");
    expect(region).toBeEmptyDOMElement();

    // It failed, but the Safe isn't there.
    state.safeStatus = "error";
    rerender(<Dashboard />);
    expect(region).toBeEmptyDOMElement();
    expect(screen.queryByRole("button", { name: "Try again." })).not.toBeInTheDocument();

    state.hasUncheckedSafes = true;
    rerender(<Dashboard />);
    expect(screen.getByRole("status")).toBe(region);
    expect(region).toHaveTextContent(TEXT);
    expect(screen.getByRole("button", { name: "Try again." })).toBeInTheDocument();
    spy.mockRestore();
  });
});
