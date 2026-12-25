import "jsr:@supabase/functions-js@2.110.7/edge-runtime.d.ts";
import {
  defaultIngestGarminDependencies,
  handleIngestGarmin,
} from "../_shared/ingest_garmin.ts";

/// Maintenance-only (verify_jwt=false): authenticated by x-shudo-garmin-secret.
/// See _shared/ingest_garmin.ts.
const dependencies = defaultIngestGarminDependencies();

Deno.serve((req: Request) => handleIngestGarmin(req, dependencies));
