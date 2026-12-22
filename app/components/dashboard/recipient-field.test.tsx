import { render, screen } from "@testing-library/react";
import type { Address } from "viem";
import { beforeEach, expect, test, vi } from "vitest";
import { RECIPIENT_TEXT } from "~/hooks/use-payment-form";
import { RecipientField } from "./recipient-field";

const ens = vi.hoisted(() => ({ name: undefined as string | undefined }));
vi.mock("wagmi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("wagmi")>()),
  useEnsName: ({ query }: { query?: { enabled?: boolean } }) => ({
    data: query?.enabled === false ? undefined : ens.name,
  }),
  useEnsAddress: () => ({ data: undefined }),
  useEnsAvatar: () => ({ data: undefined, isLoading: false }),
}));

const ADDRESS = "0x9E21c4D7a03B58fE6612dA97C0b3F845e1A6b7D4" as Address;
const SHORT = "0x9E21..b7D4";

function show(value: string, name: string | null = null) {
  render(
    <RecipientField
      value={value}
      onChange={() => {}}
      address={ADDRESS}
      name={name}
      chainId={1}
      isResolving={false}
      note={{ kind: "new", text: RECIPIENT_TEXT.new }}
    />,
  );
}

beforeEach(() => {
  ens.name = undefined;
});

test("an address without a name is shown in full, to check every character", () => {
  show(ADDRESS);
  expect(screen.getByText(ADDRESS)).toBeInTheDocument();
  expect(screen.getByText(RECIPIENT_TEXT.new)).toBeInTheDocument();
});

test("an address with an ENS name is shown with that name, and short", () => {
  ens.name = "alice.eth";
  show(ADDRESS);
  expect(screen.getByText("alice.eth")).toBeInTheDocument();
  expect(screen.getByText(SHORT)).toHaveAttribute("title", ADDRESS);
  expect(screen.queryByText(ADDRESS)).not.toBeInTheDocument();
  expect(screen.getByText(RECIPIENT_TEXT.newName)).toBeInTheDocument();
});

test("a typed name keeps that name, also when the address has another one", () => {
  ens.name = "other.eth";
  show("alice.eth", "alice.eth");
  expect(screen.getByText("alice.eth")).toBeInTheDocument();
  expect(screen.queryByText("other.eth")).not.toBeInTheDocument();
  expect(screen.getByText(SHORT)).toBeInTheDocument();
});
