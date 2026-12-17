-- AI usage booked an agent's ChatGPT calls to the OpenAI key (pay per use): OpenClaw records them as
-- provider `openai`, api `openai-responses`, and the console told the two apart by the api. Rebook
-- them to the ChatGPT subscription in the organizations that have a ChatGPT sign-in and never had an
-- OpenAI key (a credential is never deleted, only marked removed): their agents' `openai` calls
-- cannot have been a key's, at any time. An organization that has had both is left as it is: its
-- history cannot be told apart. Rows already right are not touched, so running it again changes nothing.
WITH chatgpt_org AS (
  SELECT organization_id FROM llm_credential
  GROUP BY organization_id
  HAVING bool_or(provider = 'openai_codex') AND NOT bool_or(provider = 'openai')
), hourly AS (
  UPDATE llm_usage_hourly SET credential_provider = 'openai_codex', billing = 'subscription'
  WHERE source = 'agent' AND provider = 'openai' AND credential_provider = 'openai'
    AND organization_id IN (SELECT organization_id FROM chatgpt_org)
  RETURNING 1
)
UPDATE llm_run_usage SET credential_provider = 'openai_codex', billing = 'subscription'
WHERE provider = 'openai' AND credential_provider = 'openai'
  AND organization_id IN (SELECT organization_id FROM chatgpt_org);
