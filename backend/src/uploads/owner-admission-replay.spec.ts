import { EntityManager } from "typeorm";
import { findOwnerAdmissionReceipt, recordOwnerAdmissionReceipt } from "./owner-admission-replay";

describe("owner upload admission receipt", () => {
  const operation = { ownerId: 7, kind: "folder" as const, key: "9b2f3f53-5ee7-4af6-94b0-d09308d71b11", input: ["folder", null] };
  const makeManager = () => ({ query: jest.fn(), queryRunner: { isTransactionActive: true } });

  it("finds receipt in the same transaction, bound to owner, operation kind and exact input", async () => {
    const manager = makeManager();
    manager.query.mockResolvedValue([{ matched: true, resultId: 41 }]);
    await expect(findOwnerAdmissionReceipt(manager as unknown as EntityManager, operation)).resolves.toBe(41);
    expect(manager.query.mock.calls[0][1]).toEqual([7, "folder", operation.key, JSON.stringify(operation.input)]);
  });

  it("declines the same operation key for different normalized input", async () => {
    const manager = makeManager();
    manager.query.mockResolvedValue([{ matched: false, resultId: 41 }]);
    await expect(findOwnerAdmissionReceipt(manager as unknown as EntityManager, operation)).rejects.toMatchObject({ status: 409 });
  });

  it("does not allow recording outside the transaction that creates the owner object", async () => {
    const manager = makeManager();
    manager.queryRunner.isTransactionActive = false;
    await expect(recordOwnerAdmissionReceipt(manager as unknown as EntityManager, operation, 41)).rejects.toThrow("transaction");
    expect(manager.query).not.toHaveBeenCalled();
  });
});
