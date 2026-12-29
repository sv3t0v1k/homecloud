-- Shared backup/restore fail-closed gate. The backup contains only legacy
-- storage bytes. SSD workspace/finalization device and inode recovery has no
-- confirmed contract, so pending SSD state cannot be advertised as recoverable.
DO $recovery_pending$
DECLARE
  pending_count bigint;
  has_cleanup boolean;
  has_cancellation boolean := false;
  has_copy_gate boolean;
  has_copy_journal boolean;
  copy_migration_count bigint := 0;
  version_migration_count bigint := 0;
  version_tables integer;
  has_version_publication boolean := false;
  has_owner_cancellation boolean := false;
  terminal_sql text;
BEGIN
  -- Historical schemas are supported; a partially restored version journal is
  -- not an empty journal. Physical cleanup and pending replacement cannot be
  -- reconstructed from a metadata/legacy-storage archive alone.
  version_tables := (to_regclass('public.file_versions') IS NOT NULL)::int
    + (to_regclass('public.file_version_operations') IS NOT NULL)::int
    + (to_regclass('public.file_version_cleanup') IS NOT NULL)::int;
  IF to_regclass('public.migrations') IS NOT NULL THEN
    EXECUTE $version_identity$
      SELECT count(*) FROM public.migrations WHERE timestamp=1792833700000 OR name='CreateFileVersions1792833700000'
    $version_identity$ INTO version_migration_count;
  END IF;
  IF version_tables=0 THEN
    IF version_migration_count<>0 THEN RAISE EXCEPTION 'Missing file version journal'; END IF;
  ELSE
    IF version_tables<>3 OR version_migration_count<>1 THEN
      RAISE EXCEPTION 'Unqualified file version journal';
    END IF;
    EXECUTE $version_exact$
      SELECT count(*) FROM public.migrations WHERE timestamp=1792833700000 AND name='CreateFileVersions1792833700000'
    $version_exact$ INTO pending_count;
    IF pending_count<>1 THEN RAISE EXCEPTION 'Invalid file version migration identity'; END IF;
    EXECUTE $version_pending$
      SELECT count(*) FROM public.file_version_operations
      WHERE ((state='committed' AND "resultGeneration" IS NOT NULL)
        OR (state='cancelled' AND "resultGeneration" IS NULL)) IS NOT TRUE
    $version_pending$ INTO pending_count;
    IF pending_count<>0 THEN RAISE EXCEPTION 'Unsupported pending file version operations'; END IF;
    EXECUTE 'SELECT count(*) FROM public.file_version_cleanup' INTO pending_count;
    IF pending_count<>0 THEN RAISE EXCEPTION 'Unsupported pending file version cleanup'; END IF;
  END IF;
  -- Only the exact version-publication migration enables owner cancellation.
  -- Historical public cancellation is evaluated with its original predicate.
  IF to_regclass('public.migrations') IS NOT NULL THEN
    EXECUTE $version_publication_inventory$
      SELECT count(*) FROM public.migrations WHERE timestamp=1792833710000 OR name='EnableSsdVersionPublication1792833710000'
    $version_publication_inventory$ INTO pending_count;
    IF pending_count <> 0 THEN
      IF pending_count <> 1 OR version_tables <> 3 THEN
        RAISE EXCEPTION 'Invalid file version publication inventory';
      END IF;
      EXECUTE $version_publication_exact$
        SELECT count(*)=1 FROM public.migrations WHERE timestamp=1792833710000 AND name='EnableSsdVersionPublication1792833710000'
      $version_publication_exact$ INTO has_version_publication;
      IF NOT has_version_publication THEN RAISE EXCEPTION 'Invalid file version publication identity'; END IF;
    END IF;
  END IF;
  -- Ordinary cancellation receipts are a separate exact schema authority.
  -- A corrupt/partial restore must never be treated as an empty receipt set.
  IF to_regclass('public.migrations') IS NOT NULL THEN
    EXECUTE $owner_cancel_inventory$
      SELECT count(*) FROM public.migrations WHERE timestamp=1792834700000 OR name='EnableOwnerSsdCancellation1792834700000'
    $owner_cancel_inventory$ INTO pending_count;
    IF pending_count <> 0 THEN
      IF pending_count <> 1 OR NOT has_version_publication OR to_regclass('public.ssd_owner_cancellation_requests') IS NULL THEN
        RAISE EXCEPTION 'Invalid owner SSD cancellation inventory';
      END IF;
      EXECUTE $owner_cancel_exact$
        SELECT count(*)=1 FROM public.migrations WHERE timestamp=1792834700000 AND name='EnableOwnerSsdCancellation1792834700000'
      $owner_cancel_exact$ INTO has_owner_cancellation;
      IF NOT has_owner_cancellation THEN RAISE EXCEPTION 'Invalid owner SSD cancellation identity'; END IF;
    ELSIF to_regclass('public.ssd_owner_cancellation_requests') IS NOT NULL THEN
      RAISE EXCEPTION 'Unqualified owner SSD cancellation journal';
    END IF;
  ELSIF to_regclass('public.ssd_owner_cancellation_requests') IS NOT NULL THEN
    RAISE EXCEPTION 'Missing owner SSD cancellation inventory';
  END IF;
  IF has_owner_cancellation THEN
    EXECUTE $owner_cancel_terminal$
      SELECT count(*) FROM public.ssd_owner_cancellation_requests c
      WHERE NOT EXISTS (
        SELECT 1 FROM public.ssd_finalization_operations j
        JOIN public.upload_sessions s ON s.id=j."sessionId"
        WHERE j.id=c."operationId" AND j."sessionId"=c."sessionId" AND j."userId"=c."userId"
          AND j.state='cancelled' AND j."cleanupState"='cleaned' AND j."fileId" IS NULL
          AND s.origin='owner' AND s.status='aborted' AND s."userId"=c."userId"
          AND NOT EXISTS (SELECT 1 FROM public.file_version_operations v WHERE v."sessionId"=c."sessionId")
      )
    $owner_cancel_terminal$ INTO pending_count;
    IF pending_count <> 0 THEN RAISE EXCEPTION 'Unsupported pending SSD owner cancellation'; END IF;
  END IF;
  -- A reference-only archive cannot recover an uncertain NAS side effect.
  -- Support historical pre-v3 schemas, never accept a v3 migration/table mismatch.
  IF to_regclass('public.migrations') IS NOT NULL THEN
    EXECUTE $nfs_identity$SELECT count(*) FROM public.migrations WHERE timestamp=1792833400000 OR name='CreateNfsAppendOperations1792833400000'$nfs_identity$
      INTO pending_count;
    IF to_regclass('public.nfs_append_operations') IS NULL THEN
      IF pending_count <> 0 THEN RAISE EXCEPTION 'Missing NFS append journal'; END IF;
    ELSE
      IF pending_count <> 1 THEN RAISE EXCEPTION 'Unqualified NFS append journal'; END IF;
      EXECUTE $nfs_exact$SELECT count(*) FROM public.migrations WHERE timestamp=1792833400000 AND name='CreateNfsAppendOperations1792833400000'$nfs_exact$
        INTO pending_count;
      IF pending_count <> 1 THEN RAISE EXCEPTION 'Invalid NFS append migration identity'; END IF;
    END IF;
  ELSIF to_regclass('public.nfs_append_operations') IS NOT NULL THEN
    RAISE EXCEPTION 'Missing NFS append migration inventory';
  END IF;
  IF to_regclass('public.nfs_append_operations') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM public.nfs_append_operations WHERE (phase IS NULL OR phase NOT IN (''done'',''cancelled'')) OR claim IS NOT NULL OR hold_reason IS NOT NULL OR recovery IS NOT NULL OR stage_allowed IS DISTINCT FROM false OR link_allowed IS DISTINCT FROM false'
      INTO pending_count;
    IF pending_count <> 0 THEN RAISE EXCEPTION 'Unsupported pending NFS append operations'; END IF;
  END IF;
  -- The capture protocol is an additive migration, never inferred merely
  -- from a row or a column. Historical v3 archives remain supported.
  IF to_regclass('public.migrations') IS NOT NULL THEN
    EXECUTE $capture_identity$SELECT count(*) FROM public.migrations WHERE timestamp=1792834500000 OR name='AddNfsResumableCapture1792834500000'$capture_identity$ INTO pending_count;
    IF pending_count=0 THEN
      IF EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='nfs_append_operations' AND column_name IN ('protocol','capture')) THEN
        RAISE EXCEPTION 'Unqualified NFS append capture schema';
      END IF;
    ELSE
      IF pending_count<>1 OR to_regclass('public.nfs_append_operations') IS NULL OR (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='nfs_append_operations' AND column_name IN ('protocol','capture'))<>2 THEN
        RAISE EXCEPTION 'Missing NFS append capture schema';
      END IF;
      EXECUTE $capture_exact$SELECT count(*) FROM public.migrations WHERE timestamp=1792834500000 AND name='AddNfsResumableCapture1792834500000'$capture_exact$ INTO pending_count;
      IF pending_count<>1 THEN RAISE EXCEPTION 'Invalid NFS append capture migration identity'; END IF;
      EXECUTE $capture_pending$SELECT count(*) FROM public.nfs_append_operations WHERE (
        (protocol='append-v3' AND capture IS NULL) OR
        (protocol='append-resumable-v1' AND capture IS NOT NULL AND capture->'pendingPart'='null'::jsonb AND
          ((phase='done' AND prepared IS NOT NULL AND capture->>'stageHandleSha256'=prepared->>'stageHandleSha256' AND capture->'cursor'->>'offset'=reservation->>'size' AND capture->'allocated'='true'::jsonb AND capture->'cancelRequested'='false'::jsonb) OR
          (phase='cancelled' AND (conflict_discard_approved OR capture->'cancelRequested'='true'::jsonb))))) IS NOT TRUE$capture_pending$ INTO pending_count;
      IF pending_count<>0 THEN RAISE EXCEPTION 'Unsupported pending NFS append capture operations'; END IF;
    END IF;
  END IF;
  -- Namespace operations are external to ordinary database/byte backup.
  -- Stable trash is allowed in a backup; uncertain/pending authority state
  -- is not. A destructive restore needs separate native journal proof and
  -- therefore refuses any enrolled/previously managed source in stage one.
  IF to_regclass('public.migrations') IS NOT NULL THEN
    EXECUTE $management_identity$SELECT count(*) FROM public.migrations WHERE timestamp=1792834000000 OR name='ExternalLibraryManagement1792834000000'$management_identity$ INTO pending_count;
    IF to_regclass('public.external_library_management_operations') IS NULL THEN
      IF pending_count<>0 OR to_regclass('public.external_library_management_refusals') IS NOT NULL OR EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND ((table_name='external_libraries' AND column_name IN ('management_enabled','management_pending')) OR (table_name='external_library_acl' AND column_name='manage_users'))) THEN RAISE EXCEPTION 'Missing external management journal'; END IF;
    ELSE
      IF pending_count<>1 OR to_regclass('public.external_library_management_refusals') IS NULL THEN RAISE EXCEPTION 'Unqualified external management journal'; END IF;
      EXECUTE $management_exact$SELECT count(*) FROM public.migrations WHERE timestamp=1792834000000 AND name='ExternalLibraryManagement1792834000000'$management_exact$ INTO pending_count;
      IF pending_count<>1 THEN RAISE EXCEPTION 'Invalid external management migration identity'; END IF;
      EXECUTE 'SELECT count(*) FROM public.external_library_management_operations WHERE phase IS NULL OR phase NOT IN (''reconciled'',''rejected'')' INTO pending_count;
      IF pending_count<>0 THEN RAISE EXCEPTION 'Unsupported pending external management operations'; END IF;
      EXECUTE 'SELECT count(*) FROM public.external_libraries WHERE management_pending IS NOT NULL' INTO pending_count;
      IF pending_count<>0 THEN RAISE EXCEPTION 'Unreconciled external management fence'; END IF;
      IF current_setting('homecloud.management_restore',true)='on' THEN
        EXECUTE 'SELECT (SELECT count(*) FROM public.external_libraries WHERE management_enabled) + (SELECT count(*) FROM public.external_library_management_operations) + (SELECT count(*) FROM public.external_library_management_refusals)' INTO pending_count;
        IF pending_count<>0 THEN RAISE EXCEPTION 'Managed external source requires separately qualified native journal restore'; END IF;
      END IF;
    END IF;
  ELSIF to_regclass('public.external_library_management_operations') IS NOT NULL OR to_regclass('public.external_library_management_refusals') IS NOT NULL THEN
    RAISE EXCEPTION 'Missing external management migration inventory';
  END IF;
  -- A resumable capture is private to the storage authority, not contained
  -- in the database/storage backup. Active state must be reconciled first.
  -- Historical schemas are accepted only with no capture table or migration.
  IF to_regclass('public.migrations') IS NOT NULL THEN
    EXECUTE $capture_identity$SELECT count(*) FROM public.migrations WHERE timestamp=1792834200000 OR name='ExternalLibraryReplacementCapture1792834200000'$capture_identity$ INTO pending_count;
    IF to_regclass('public.external_library_replacement_captures') IS NULL THEN
      IF pending_count<>0 THEN RAISE EXCEPTION 'Missing external replacement capture journal'; END IF;
    ELSE
      IF pending_count<>1 THEN RAISE EXCEPTION 'Unqualified external replacement capture journal'; END IF;
      EXECUTE $capture_exact$SELECT count(*) FROM public.migrations WHERE timestamp=1792834200000 AND name='ExternalLibraryReplacementCapture1792834200000'$capture_exact$ INTO pending_count;
      IF pending_count<>1 THEN RAISE EXCEPTION 'Invalid external replacement capture migration identity'; END IF;
      EXECUTE 'SELECT count(*) FROM public.external_library_replacement_captures WHERE phase IS NULL OR phase NOT IN (''cancelled'',''finished'')' INTO pending_count;
      IF pending_count<>0 THEN RAISE EXCEPTION 'Unsupported pending external replacement captures'; END IF;
      IF current_setting('homecloud.management_restore',true)='on' THEN
        EXECUTE 'SELECT count(*) FROM public.external_library_replacement_captures' INTO pending_count;
        IF pending_count<>0 THEN RAISE EXCEPTION 'External replacement capture requires separately qualified native journal restore'; END IF;
      END IF;
    END IF;
  ELSIF to_regclass('public.external_library_replacement_captures') IS NOT NULL THEN
    RAISE EXCEPTION 'Missing external replacement capture migration inventory';
  END IF;
  IF to_regclass('public.upload_workspaces') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM public.upload_sessions WHERE status IN (''pending'',''uploading'') AND ("workspaceId" IS NULL OR "workspaceId" <> ''87798389-88af-4ea5-a3e7-8e69a3c7bb01''::uuid)' INTO pending_count;
    IF pending_count <> 0 THEN
      RAISE EXCEPTION 'Unsupported pending SSD/nonlegacy uploads: no confirmed recovery mechanism';
    END IF;
  END IF;
  IF to_regclass('public.ssd_finalization_operations') IS NOT NULL THEN
    SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='ssd_finalization_operations' AND column_name='cleanupState') INTO has_cleanup;
    IF to_regclass('public.migrations') IS NOT NULL THEN
      EXECUTE $identity$
        SELECT count(*) = 1 AND bool_and(
          timestamp = 1792832300000 AND name = 'CancelPublicSsdFinalization1792832300000')
        FROM public.migrations
        WHERE timestamp = 1792832300000 OR name = 'CancelPublicSsdFinalization1792832300000'
      $identity$ INTO has_cancellation;
    END IF;
    IF has_cleanup AND has_cancellation THEN
      -- A cancellation has no File receipt. Its session, quota reservation
      -- and mutable chunk rows must all have reached their terminal state.
      terminal_sql := $terminal$
        SELECT count(*) FROM public.ssd_finalization_operations o
        WHERE (o."cleanupState" = 'cleaned' AND (
          (o.state = 'committed' AND o."cancellationTransaction" IS NULL) OR (
            o.state = 'cancelled' AND o."fileId" IS NULL AND o."cancellationTransaction" IS NOT NULL AND
            o.binding->>'targetStorageId' = 'f2f5c4b0-8d57-4c49-9f8c-0d095b344601' AND
            o.binding->>'relativeObjectKey' = o."userId"::text || '/' || o.id::text || '.ssd-finalized' AND
            o.binding->>'storagePath' = (o.binding->>'targetRoot') || '/' || (o.binding->>'relativeObjectKey') AND
            o.binding->>'temporaryPath' = (o.binding->>'targetRoot') || '/' || o."userId"::text || '/.' || o.id::text || '.assembling' AND
            EXISTS (
              SELECT 1 FROM public.upload_sessions s
              WHERE s.id = o."sessionId" AND s."userId" = o."userId"
                AND s."uploadId" = o."uploadId" AND s.origin = 'public'
                AND s."workspaceId" = '99ca4521-b94d-4d54-94a8-7c207af52202'::uuid
                AND s."tempPath" = o.binding->>'sourcePath'
                AND s."workspaceId"::text = o.binding->>'sourceWorkspaceId'
                AND s.status = 'aborted' AND s."expectedSha256" = o."expectedSha256"
            ) AND NOT EXISTS (
              SELECT 1 FROM public.upload_chunks c WHERE c."sessionId" = o."sessionId"
            ) AND NOT EXISTS (
              SELECT 1 FROM public.files f
              WHERE (f."userId" = o."userId" AND f."uploadId" = o."uploadId")
                 OR f."storagePath" IN (o.binding->>'storagePath', o.binding->>'temporaryPath')
                 OR f."relativeObjectKey" IN (o.binding->>'relativeObjectKey',
                     o."userId"::text || '/.' || o.id::text || '.assembling')
            )
          )
        )) IS NOT TRUE
      $terminal$;
      IF has_version_publication THEN
        terminal_sql := replace(terminal_sql, 's.origin = ''public''', $owner_origin$
          (s.origin='public' OR (s.origin='owner' AND EXISTS (
            SELECT 1 FROM public.file_version_operations v
            WHERE v."sessionId"=o."sessionId" AND v."userId"=o."userId"
              AND v.kind='replace' AND v.state='cancelled' AND v."resultGeneration" IS NULL
          )))
        $owner_origin$);
        terminal_sql := replace(terminal_sql, ')) IS NOT TRUE', $version_terminal$
          ) AND (o.state <> 'cancelled' OR (
            NOT EXISTS (SELECT 1 FROM public.file_versions h
              WHERE h."storagePath" IN (o.binding->>'storagePath',o.binding->>'temporaryPath') OR
                (h."storageLocationId"::text=o.binding->>'targetStorageId'
                AND h."relativeObjectKey" IN (o.binding->>'relativeObjectKey',o."userId"::text || '/.' || o.id::text || '.assembling')))
            AND NOT EXISTS (SELECT 1 FROM public.file_version_cleanup c
              WHERE c."storagePath" IN (o.binding->>'storagePath',o.binding->>'temporaryPath') OR
                (c."storageLocationId"::text=o.binding->>'targetStorageId'
                AND c."relativeObjectKey" IN (o.binding->>'relativeObjectKey',o."userId"::text || '/.' || o.id::text || '.assembling')))
          ))) IS NOT TRUE
        $version_terminal$);
      END IF;
      IF has_owner_cancellation THEN
        -- Extend only the exact owner predicate. Public and version cancellation
        -- remain constrained by their original session/placement checks.
        terminal_sql := replace(terminal_sql, $owner_origin$
          (s.origin='public' OR (s.origin='owner' AND EXISTS (
            SELECT 1 FROM public.file_version_operations v
            WHERE v."sessionId"=o."sessionId" AND v."userId"=o."userId"
              AND v.kind='replace' AND v.state='cancelled' AND v."resultGeneration" IS NULL
          )))
        $owner_origin$, $ordinary_origin$
          (s.origin='public' OR (s.origin='owner' AND (
            EXISTS (SELECT 1 FROM public.file_version_operations v
              WHERE v."sessionId"=o."sessionId" AND v."userId"=o."userId"
                AND v.kind='replace' AND v.state='cancelled' AND v."resultGeneration" IS NULL)
            OR EXISTS (SELECT 1 FROM public.ssd_owner_cancellation_requests c
              WHERE c."operationId"=o.id AND c."sessionId"=o."sessionId" AND c."userId"=o."userId"
              AND NOT EXISTS (SELECT 1 FROM public.file_version_operations v WHERE v."sessionId"=c."sessionId"))
          )))
        $ordinary_origin$);
      END IF;
      EXECUTE terminal_sql INTO pending_count;
    ELSIF has_cleanup THEN
      EXECUTE 'SELECT count(*) FROM public.ssd_finalization_operations WHERE state IS DISTINCT FROM ''committed'' OR "cleanupState" IS DISTINCT FROM ''cleaned''' INTO pending_count;
    ELSE
      -- Schema 518 has no cleanup checkpoint: even committed rows do not
      -- prove that SSD source cleanup completed. Reject every retained row.
      EXECUTE 'SELECT count(*) FROM public.ssd_finalization_operations' INTO pending_count;
    END IF;
    IF pending_count <> 0 THEN
      RAISE EXCEPTION 'Unsupported pending SSD finalization/cleanup: restored device/inode identity is unproven';
    END IF;
  END IF;

  -- The copy journal is a durable accounting obligation.
  -- An unresolved operation cannot be advertised as safely recoverable.
  has_copy_gate :=
    to_regclass('public.file_copy_admission') IS NOT NULL;

  has_copy_journal :=
    to_regclass('public.file_copy_operations') IS NOT NULL;

  IF to_regclass('public.migrations') IS NOT NULL THEN
    EXECUTE
      'SELECT count(*) FROM public.migrations
       WHERE timestamp = 1792831300000
          OR name = ''FileCopyAdmission1792831300000'''
      INTO copy_migration_count;
  END IF;

  IF has_copy_gate IS DISTINCT FROM has_copy_journal THEN
    RAISE EXCEPTION
      'Incomplete file copy journal schema';
  END IF;

  IF NOT has_copy_gate THEN
    IF copy_migration_count <> 0 THEN
      RAISE EXCEPTION
        'File copy migration exists without journal tables';
    END IF;
  ELSE
    IF copy_migration_count <> 1 THEN
      RAISE EXCEPTION
        'Unqualified file copy journal migration';
    END IF;

    EXECUTE
      'SELECT count(*) FROM public.migrations
       WHERE timestamp = 1792831300000
         AND name = ''FileCopyAdmission1792831300000'''
      INTO copy_migration_count;

    IF copy_migration_count <> 1 THEN
      RAISE EXCEPTION
        'Invalid file copy migration identity';
    END IF;

    EXECUTE
      'SELECT count(*) FROM public.file_copy_admission'
      INTO pending_count;

    IF pending_count <> 1 THEN
      RAISE EXCEPTION
        'Invalid file copy admission singleton';
    END IF;

    EXECUTE
      'SELECT count(*) FROM public.file_copy_admission
       WHERE id IS TRUE'
      INTO pending_count;

    IF pending_count <> 1 THEN
      RAISE EXCEPTION
        'Invalid file copy admission identity';
    END IF;

    EXECUTE
      'SELECT count(*) FROM public.file_copy_operations
       WHERE state IS NULL
          OR state NOT IN (''committed'', ''released'')'
      INTO pending_count;

    IF pending_count <> 0 THEN
      RAISE EXCEPTION
        'Unsupported pending file copy operations';
    END IF;
  END IF;

END
$recovery_pending$;
