import type { Pool } from "pg";
import { sendWebhook } from "./network.js";

export const reviewMigration = `
ALTER TABLE leads ADD COLUMN version integer NOT NULL DEFAULT 1,
  ADD COLUMN reviewed jsonb, ADD COLUMN review_event jsonb;
CREATE TABLE webhook_settings (id boolean PRIMARY KEY CHECK (id), destination text);
INSERT INTO webhook_settings VALUES (true,NULL);
CREATE TABLE webhook_deliveries (
  event_id uuid PRIMARY KEY, lead_id uuid NOT NULL REFERENCES leads, version integer NOT NULL,
  payload jsonb NOT NULL, destination text, state text NOT NULL,
  token uuid, expires_at timestamptz, attempts jsonb NOT NULL DEFAULT '[]',
  UNIQUE(lead_id,version),
  CHECK (state IN ('not_configured','pending','sending','failed','delivered'))
);
CREATE INDEX webhook_work ON webhook_deliveries(state,expires_at) WHERE state IN ('pending','sending');
CREATE INDEX lead_dashboard ON leads ((coalesce(reviewed,result)->>'status'),created_at DESC,id) WHERE result IS NOT NULL;

CREATE FUNCTION queue_lead_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  snapshot jsonb := coalesce(NEW.reviewed,NEW.result);
  status text := snapshot->>'status';
  event uuid := gen_random_uuid();
  target text;
BEGIN
  IF status IN ('APPROVED','AUTO_QUALIFIED') THEN
    SELECT destination INTO target FROM webhook_settings WHERE id;
    INSERT INTO webhook_deliveries(event_id,lead_id,version,payload,destination,state)
    VALUES(event,NEW.id,NEW.version,jsonb_build_object(
      'event_id',event,'lead_id',NEW.id,'occurred_at',now(),
      'event_type',CASE status WHEN 'APPROVED' THEN 'lead.approved' ELSE 'lead.auto_qualified' END,
      'status',status,'extracted',snapshot->'extracted','enrichment',snapshot->'enrichment','routing_reason',snapshot->'routing_reason'),
      target,CASE WHEN target IS NULL THEN 'not_configured' ELSE 'pending' END)
    ON CONFLICT(lead_id,version) DO NOTHING;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER lead_delivery AFTER INSERT OR UPDATE OF result,reviewed ON leads
  FOR EACH ROW WHEN (NEW.result IS NOT NULL) EXECUTE FUNCTION queue_lead_delivery();
UPDATE leads SET result=result WHERE result->>'status'='AUTO_QUALIFIED';
`;

export async function claimDelivery(pool: Pool) {
  // A process may have died after the receiver accepted the event.
  await pool.query(`UPDATE webhook_deliveries SET state='failed',token=NULL,expires_at=NULL,
    attempts=jsonb_set(attempts,ARRAY[(jsonb_array_length(attempts)-1)::text,'error'],to_jsonb('Delivery outcome unknown after restart'::text))
    WHERE state='sending' AND expires_at<=now()`);
  const {rows} = await pool.query(`WITH job AS (
    SELECT event_id FROM webhook_deliveries WHERE state='pending' ORDER BY event_id FOR UPDATE SKIP LOCKED LIMIT 1
  ) UPDATE webhook_deliveries d SET state='sending',token=gen_random_uuid(),expires_at=now()+interval '30 seconds',
    attempts=attempts||jsonb_build_array(jsonb_build_object('started_at',now()))
    FROM job WHERE d.event_id=job.event_id RETURNING d.event_id,d.destination,d.payload,d.token`);
  return rows[0] as {event_id:string;destination:string;payload:Record<string,unknown>;token:string} | undefined;
}

export async function deliver(pool: Pool, job: NonNullable<Awaited<ReturnType<typeof claimDelivery>>>, send=sendWebhook) {
  const start=performance.now();
  let status:number|null=null, error:string|null=null;
  try {
    status=await send(job.destination,job.payload,job.event_id);
    if (status<200 || status>=300) error="Receiver returned HTTP "+status;
  } catch { error="Destination check or delivery failed"; }
  const attempt={ host:new URL(job.destination).hostname, status, error, elapsed_ms:Math.round(performance.now()-start), finished_at:new Date().toISOString() };
  await pool.query(`UPDATE webhook_deliveries SET state=$3,token=NULL,expires_at=NULL,
    attempts=jsonb_set(attempts,ARRAY[(jsonb_array_length(attempts)-1)::text],(attempts->-1)||$4::jsonb)
    WHERE event_id=$1 AND token=$2`,[job.event_id,job.token,error ? "failed" : "delivered",attempt]);
}
