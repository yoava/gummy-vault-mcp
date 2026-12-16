/** Test support: an in-memory audit log. Not used by the server. */
import type { Audit, AuditRecord } from "../contracts.js";

export class FakeAudit implements Audit {
  readonly records: AuditRecord[] = [];
  attempts = 0;
  failing = false;
  failed = false;

  append(record: AuditRecord): Promise<void> {
    this.attempts++;
    if (this.failing) {
      this.failed = true;
      return Promise.reject(new Error("disk full"));
    }
    this.records.push(record);
    return Promise.resolve();
  }

  hashPath(rel: string): string {
    return `hash(${rel})`;
  }
}
