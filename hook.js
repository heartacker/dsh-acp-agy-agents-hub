#!/usr/bin/env node
/**
 * dsh-antigravity PreToolUse hook.
 *
 * agy invokes this hook (registered in <workspace>/.agents/hooks.json) before
 * every tool call. It forwards the hook payload to the plugin's loopback
 * HTTP endpoint, which routes the decision through DSH's approval chain,
 * and prints the decision on stdout in agy's protojson shape:
 *
 *   {"decision":"allow"}
 *   {"decision":"deny","reason":"..."}
 *
 * Fail closed: any transport or protocol failure denies the tool call.
 */

const ALLOW = () => JSON.stringify({ decision: 'allow' })
const DENY = reason => JSON.stringify({ decision: 'deny', reason: `dsh-antigravity: ${reason}` })

function fail(message) {
  process.stdout.write(DENY(message))
  process.exit(0)
}

const args = process.argv.slice(2)
const url = args[args.indexOf('--url') + 1]
const token = args[args.indexOf('--token') + 1]
if (typeof url !== 'string' || url === '' || typeof token !== 'string' || token === '') {
  fail('hook invoked without --url/--token')
}

let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => { input += chunk })
process.stdin.on('error', () => fail('cannot read hook payload from stdin'))
process.stdin.on('end', async () => {
  let payload = null
  try { payload = JSON.parse(input) } catch { fail('hook payload is not valid JSON') }

  let response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10 * 60_000),
    })
  } catch (error) {
    fail(`approval endpoint unreachable (${error instanceof Error ? error.message : String(error)})`)
  }
  if (!response.ok) {
    fail(`approval endpoint answered HTTP ${response.status}`)
  }
  let decision = null
  try { decision = JSON.parse(await response.text()) } catch { /* fall through */ }
  if (decision === null || typeof decision.decision !== 'string' || decision.decision === '') {
    fail('approval endpoint returned no decision')
  }
  process.stdout.write(JSON.stringify({
    decision: decision.decision,
    ...(typeof decision.reason === 'string' && decision.reason !== '' ? { reason: decision.reason } : {}),
  }))
})
