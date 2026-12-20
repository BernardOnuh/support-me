import { describe, it, expect } from "vitest";
import {
  parseContractError,
  CHARGE_ERRORS,
  CONTRACT_ERRORS,
  REGISTRY_ERRORS,
} from "../contract";

describe("parseContractError", () => {
  it("parses Soroban Error(Contract, #N) patterns correctly for DonationError", () => {
    expect(parseContractError("HostError: Error(Contract, #5)")).toBe(
      CONTRACT_ERRORS[5],
    );
    expect(parseContractError("Error(Contract, #7)")).toBe(CONTRACT_ERRORS[7]);
    expect(parseContractError("Transaction failed: Error(Contract, 8)")).toBe(
      CONTRACT_ERRORS[8],
    );
    // Code 9 is intentionally unused in DonationError; codes 10+ must not be shifted
    expect(CONTRACT_ERRORS[9]).toBeUndefined();
    expect(parseContractError("Error(Contract, #9)")).toBeNull();
    expect(parseContractError("Error(Contract, #10)")).toBe(
      "Donation amount is below the minimum limit.",
    );
    expect(parseContractError("Error(Contract, #11)")).toBe(
      "Donation amount exceeds the maximum limit.",
    );
    expect(parseContractError("Error(Contract, #12)")).toBe(
      "Subscription is not due for renewal yet.",
    );
    expect(parseContractError("Error(Contract, #13)")).toBe(
      "Subscription is not active.",
    );
    expect(parseContractError("Error(Contract, #14)")).toBe(
      "Subscription not found.",
    );
    expect(parseContractError("Error(Contract, #27)")).toBe(
      "Arithmetic overflow or underflow.",
    );
  });

  it("maps DonationError codes 28-34 including ProposalExpired and SelfDonation (#659)", () => {
    expect(parseContractError("Error(Contract, #28)")).toBe(CONTRACT_ERRORS[28]);
    expect(parseContractError("Error(Contract, #29)")).toBe(CONTRACT_ERRORS[29]);
    expect(parseContractError("Error(Contract, #30)")).toBe(CONTRACT_ERRORS[30]);
    expect(parseContractError("Error(Contract, #31)")).toBe(CONTRACT_ERRORS[31]);
    expect(parseContractError("Error(Contract, #32)")).toBe(CONTRACT_ERRORS[32]);
    expect(parseContractError("Error(Contract, #33)")).toBe(
      "You cannot donate or subscribe to yourself.",
    );
    expect(parseContractError("Error(Contract, #34)")).toBe(CONTRACT_ERRORS[34]);
  });

  it("separates ChargeError from DonationError on overlapping codes (#659)", () => {
    // Codes 1 and 2 belong to ChargeError, not DonationError
    expect(CONTRACT_ERRORS[1]).toBeUndefined();
    expect(CONTRACT_ERRORS[2]).toBeUndefined();
    expect(parseContractError("Error(Contract, #1)", "donation")).toBeNull();
    expect(parseContractError("Error(Contract, #1)", "charge")).toBe(
      CHARGE_ERRORS[1],
    );
    expect(parseContractError("Error(Contract, #2)", "charge")).toBe(
      CHARGE_ERRORS[2],
    );

    // Code 3 is NotInitialized in DonationError, but TokenNotAllowed in ChargeError
    expect(parseContractError("Error(Contract, #3)", "donation")).toBe(
      "Contract is not initialized.",
    );
    expect(parseContractError("Error(Contract, #3)", "charge")).toBe(
      "This token is no longer in the allowlist.",
    );

    // Code 4 is AlreadyInitialized in DonationError, but AmountOutOfBounds in ChargeError
    expect(parseContractError("Error(Contract, #4)", "donation")).toBe(
      "Contract is already initialized.",
    );
    expect(parseContractError("Error(Contract, #4)", "charge")).toBe(
      "Subscription amount is outside the current donation limits.",
    );
  });

  it("supports RegistryError lookup via the registry domain", () => {
    expect(parseContractError("Error(Contract, #1)", "registry")).toBe(
      REGISTRY_ERRORS[1],
    );
    expect(parseContractError("Error(Contract, #21)", "registry")).toBe(
      REGISTRY_ERRORS[21],
    );
    expect(parseContractError("Error(Contract, #29)", "registry")).toBe(
      REGISTRY_ERRORS[29],
    );
  });

  it("maps known text patterns when no error code is present", () => {
    expect(
      parseContractError(new Error("insufficient balance in account")),
    ).toMatch(/Insufficient balance/i);
    expect(
      parseContractError(new Error("insufficient allowance for spender")),
    ).toMatch(/Insufficient allowance/i);
    expect(
      parseContractError(new Error("contract is currently paused")),
    ).toMatch(/contract is currently paused/i);
    expect(
      parseContractError(new Error("token is not in the allowlist")),
    ).toMatch(/not accepted for donations/i);
  });

  it("returns null for unparseable errors", () => {
    expect(parseContractError(null)).toBeNull();
    expect(parseContractError(undefined)).toBeNull();
    expect(
      parseContractError(new Error("unrecognized internal server fault")),
    ).toBeNull();
  });
});
