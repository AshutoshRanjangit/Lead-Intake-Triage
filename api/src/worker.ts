import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { mx, website } from "./network.js";
import { Deferred, pacedExtract } from "./quota.js";
import { triage } from "./triage.js";
import { claimDelivery, deliver } from "./outbox.js";

type Job = { id: string; raw_text: string; claim_token: string };
export class Worker {
  private active = new Set<Promise<void>>();
  private draining = false;
  private again = false;
  private stopped = false;
  private timer?: NodeJS.Timeout;

  constructor(private pool: Pool, private processLead = (job: Job, deadline: AbortSignal) =>
    triage(job.raw_text, {
      extract: pacedExtract(pool, job.id, deadline),
      mx: domain => mx(domain, deadline),
      website: domain => website(domain, deadline),
    }), private sendDelivery = deliver) {}

  wake = () => {
    if (this.stopped) return;
    clearTimeout(this.timer);
    if (this.draining) { this.again = true; return; }
    this.draining = true;
    void this.drain().catch(() => this.schedule(2000)).finally(() => {
      this.draining = false;
      if (this.again) { this.again = false; this.wake(); }
    });
  };

  private schedule(ms: number) {
    if (!this.stopped) this.timer = setTimeout(this.wake, Math.max(20,ms));
  }

  private async drain() {
    while (!this.stopped && this.active.size < 2) {
      const delivery = await claimDelivery(this.pool);
      if (delivery) {
        this.track(this.sendDelivery(this.pool,delivery));
        continue;
      }
      const { rows } = await this.pool.query<Job>(
        "WITH job AS (SELECT id FROM leads WHERE result IS NULL AND failure IS NULL AND " +
        "coalesce(expires_at,due_at)<=now() ORDER BY " +
        "(channel='interactive' OR created_at<now()-interval '2 minutes') DESC,created_at,id FOR UPDATE SKIP LOCKED LIMIT 1) " +
        "UPDATE leads SET claim_token=$1,expires_at=now()+interval '90 seconds' FROM job WHERE leads.id=job.id RETURNING leads.id,raw_text,claim_token",
        [randomUUID()]);
      if (!rows.length) {
        const {rows:[next]} = await this.pool.query(`SELECT extract(epoch FROM min(due)-now())*1000 AS ms FROM (
          SELECT coalesce(expires_at,due_at) AS due FROM leads WHERE result IS NULL AND failure IS NULL
          UNION ALL SELECT expires_at FROM webhook_deliveries WHERE state='sending'
        ) work`);
        if (next.ms !== null) this.schedule(Number(next.ms));
        break;
      }
      this.track(this.run(rows[0]));
    }
  }

  private track(work: Promise<void>) {
    const task=work.catch(() => { /* Recover after the persisted lease expires. */ })
      .finally(()=>{ this.active.delete(task); this.wake(); });
    this.active.add(task);
  }

  private async run(job: Job) {
    const key = [job.id,job.claim_token];
    try {
      const deadline = AbortSignal.timeout(30000);
      const result = { lead_id: job.id, ...await this.processLead(job, deadline) };
      deadline.throwIfAborted();
      await this.pool.query("UPDATE leads SET result=$3,claim_token=NULL,expires_at=NULL WHERE id=$1 AND claim_token=$2",[...key,result]);
    } catch (error) {
      if (error instanceof Deferred) {
        await this.pool.query("UPDATE leads SET due_at=$3,claim_token=NULL,expires_at=NULL WHERE id=$1 AND claim_token=$2",[...key,error.at]);
      } else {
        await this.pool.query("UPDATE leads SET failures=failures+1, failure=CASE WHEN failures>=2 THEN 'Processing failed' END, " +
          "due_at=now()+interval '2 seconds',claim_token=NULL,expires_at=NULL WHERE id=$1 AND claim_token=$2",key);
      }
    }
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    while (this.draining) await new Promise(resolve => setTimeout(resolve,20));
    await Promise.allSettled(this.active);
  }
}
