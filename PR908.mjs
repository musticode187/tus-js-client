// Characterization of tus-js-client PR 908 c72a552a. Both cases use a custom retry callback.
// From the repo root, build with npm run build-transpile and run node PR908.mjs original.
// For the control, include status === 429 in both 5xx checks in lib/upload.ts,
// rebuild, then run node PR908.mjs extended. Assertions document observed behavior.
// Tested locally with Node 26.13.1. Prepared with Codex.
import assert from 'node:assert/strict'
import http from 'node:http'
import { Upload } from 'tus-js-client'

const extended = process.argv[2] === 'extended'
assert.ok(extended || process.argv[2] === 'original')
for (const fingerprint of [false, true]) {
  for (const allow of [false, true]) {
    for (const creation of [false, true]) {
      const events = []
      const beforePost = []
      let posts = 0
      let bytes = 0
      const saved = new Map()
      const server = http.createServer(async (req, res) => {
        let body = ''
        for await (const chunk of req) body += chunk
        bytes += Buffer.byteLength(body)
        if (req.method === 'POST') beforePost.push(events.slice())
        events.push(req.method + ' ' + req.url + (body ? '@' + req.headers['upload-offset'] + '=' + body : ''))
        if (req.method === 'HEAD') res.writeHead(429)
        else if (req.method === 'POST') res.writeHead(201, { Location: '/new' + ++posts })
        else if (req.method === 'PATCH') res.writeHead(204, { 'Upload-Offset': '2' })
        else res.writeHead(405)
        res.end()
      })
      await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok))
      const endpoint = 'http://127.0.0.1:' + server.address().port + '/'
      saved.set('key', endpoint + 'old')
      const { promise, resolve, reject } = Promise.withResolvers()
      const timeout = setTimeout(() => reject(new Error(JSON.stringify(events))), 3000)
      try {
        const upload = new Upload(new Blob(['ab']), {
          ...(creation ? { endpoint } : {}),
          retryDelays: [0],
          ...(fingerprint ? { fingerprint: async () => 'test-blob', storeFingerprintForResuming: true } : {}),
          urlStorage: {
            removeUpload: async key => { assert.ok(saved.delete(key)); events.push('remove') },
            addUpload: async (_, entry) => {
              events.push('add ' + new URL(entry.uploadUrl).pathname)
              saved.set('new', entry.uploadUrl)
              return 'new'
            },
          },
          onShouldRetry(error, attempt) {
            events.push('hook ' + error.originalResponse?.getStatus() + '#' + attempt)
            return allow
          },
          onSuccess() { events.push('success'); resolve() },
          onError(error) {
            events.push('error ' + error.originalResponse?.getStatus())
            resolve()
          },
        })
        upload.resumeFromPreviousUpload({ uploadUrl: endpoint + 'old', urlStorageKey: 'key' })
        upload.start()
        await promise
        await new Promise(ok => setTimeout(ok, 100))
        const stored = [...saved.values()].map(url => new URL(url).pathname)
        const current = upload.url && new URL(upload.url).pathname
        console.log(JSON.stringify({ extended, fingerprint, allow, creation, beforePost, events, bytes, stored, current }))
        const first = ['HEAD /old', ...(extended ? [] : ['remove'])]
        const pending = [...first, ...(extended || !creation ? ['hook 429#0', ...(allow ? ['HEAD /old'] : [])] : [])]
        assert.deepEqual(beforePost, creation ? [pending] : [])
        const added = creation && !extended && fingerprint
        assert.deepEqual(events, [...pending, ...(creation ?
          ['POST /', ...(added ? ['add /new1'] : []), 'PATCH /new1@0=ab', 'success'] :
          ['error 429'])])
        assert.equal(bytes, creation ? 2 : 0)
        assert.deepEqual(stored, extended ? ['/old'] : added ? ['/new1'] : [])
        assert.equal(current, creation ? '/new1' : '/old')
      } finally {
        clearTimeout(timeout)
        server.closeAllConnections()
        await new Promise((ok) => server.close(ok))
      }
    }
  }
}
