# Rotating the secrets encryption key

Ingest signing secrets and destination secrets are encrypted at rest with
`SECRETS_ENCRYPTION_KEY`. Each stored value records which key encrypted it
(`enc:v1:<key id>:...`), so you can rotate keys with no downtime.

## Steps

1. **Generate a new key.**
   ```sh
   openssl rand -base64 32
   ```

2. **Deploy with both keys.** Set the new key as current and move the old one to the
   previous list, on **every** API and worker instance:
   ```sh
   SECRETS_ENCRYPTION_KEY=<new key>
   SECRETS_ENCRYPTION_PREVIOUS_KEYS=<old key>
   ```
   New secrets are now encrypted with the new key, and existing ones are still readable.
   Finish this rollout before step 3: an instance that only has the old key can't read
   values the new key encrypted.

3. **Re-encrypt everything onto the new key.** With the same two variables set:
   ```sh
   DATABASE_URL=... npm run encrypt-secrets
   ```
   It works in batches while the app keeps running, and is safe to re-run. When it's done
   it prints either `All secrets are on key <id>`, or how many still need doing.

4. **Remove the old key.** Unset `SECRETS_ENCRYPTION_PREVIOUS_KEYS` and redeploy.

Keep the old key in your secret store until step 4 is done, and keep each key backed up.
A secret encrypted with a key you no longer have can't be recovered, only reissued.

## If something goes wrong

- **Deliveries dead-letter with `SECRET_DECRYPT_FAILED` and ingest returns 500** with a
  message naming a key id: an instance is missing that key. Add it back to
  `SECRETS_ENCRYPTION_PREVIOUS_KEYS`, then replay the dead-lettered deliveries.
- **First-time setup** (secrets still in plain text): set only `SECRETS_ENCRYPTION_KEY`
  and run `npm run encrypt-secrets`.
