import { useState } from 'react'

type Wallet = { address: string; privateKey: string; balance: number }

const API = '/api/tatum'

export default function App() {
  const [wallets, setWallets] = useState<Wallet[]>([])
  const [count, setCount] = useState(3)
  const [amount, setAmount] = useState(0.01)
  const [topupAddr, setTopupAddr] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [log, setLog] = useState<string[]>([])

  function append(msg: string) {
    setLog((prev) => [...prev, msg])
  }

  async function call(path: string, body?: any) {
    setLoading(true)
    setError(null)
    try {
      const res = await fetch(`${API}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`)
      return data
    } catch (e: any) {
      setError(e?.message || String(e))
      throw e
    } finally {
      setLoading(false)
    }
  }

  async function generate() {
    try {
      const data = await call('/wallets/generate', { count })
      setWallets((prev) => [...prev, ...data.wallets])
      append(`Generated ${data.generated} wallet(s)`)
    } catch {}
  }

  async function fill() {
    try {
      const addrs = wallets.map((w) => w.address)
      const data = await call('/wallets/fill-sequence', { addresses: addrs, amount })
      append(`Filled ${data.filled} wallet(s)`)
      const updated = await call('/state')
      setWallets(updated.wallets)
    } catch {}
  }

  async function topup() {
    try {
      const data = await call('/wallets/topup', { address: topupAddr, amount })
      append(`Topped up ${data.address} -> ${data.balance}`)
      const updated = await call('/state')
      setWallets(updated.wallets)
    } catch {}
  }

  async function refill() {
    try {
      const addrs = wallets.map((w) => w.address)
      const data = await call('/operator/refill', { addresses: addrs, amount })
      append(`Refilled ${data.refilled} wallet(s)`)
      const updated = await call('/state')
      setWallets(updated.wallets)
    } catch {}
  }

  async function reset() {
    try {
      await call('/wallets/reset')
      setWallets([])
      append('Reset all wallets')
    } catch {}
  }

  return (
    <div className="min-h-screen bg-gray-100 p-6">
      <div className="max-w-4xl mx-auto space-y-6">
        <h1 className="text-2xl font-bold">Tatum Wallet Dispenser</h1>

        {error && (
          <div className="bg-red-100 text-red-700 p-3 rounded">{error}</div>
        )}

        <div className="bg-white p-4 rounded shadow space-y-3">
          <div className="flex gap-2 items-center">
            <label>Count:</label>
            <input
              type="number"
              value={count}
              onChange={(e) => setCount(Number(e.target.value))}
              className="border p-1 w-20"
            />
            <button onClick={generate} disabled={loading} className="bg-blue-500 text-white px-3 py-1 rounded disabled:opacity-50">
              Generate
            </button>
          </div>
          <div className="flex gap-2 items-center">
            <label>Amount:</label>
            <input
              type="number"
              value={amount}
              onChange={(e) => setAmount(Number(e.target.value))}
              className="border p-1 w-20"
            />
            <button onClick={fill} disabled={loading || wallets.length === 0} className="bg-green-500 text-white px-3 py-1 rounded disabled:opacity-50">
              Fill Sequence
            </button>
            <button onClick={refill} disabled={loading || wallets.length === 0} className="bg-purple-500 text-white px-3 py-1 rounded disabled:opacity-50">
              Refill
            </button>
            <button onClick={reset} disabled={loading} className="bg-red-500 text-white px-3 py-1 rounded disabled:opacity-50">
              Reset
            </button>
          </div>
          <div className="flex gap-2 items-center">
            <input
              type="text"
              value={topupAddr}
              onChange={(e) => setTopupAddr(e.target.value)}
              placeholder="address to topup"
              className="border p-1 flex-1"
            />
            <button onClick={topup} disabled={loading} className="bg-yellow-500 text-white px-3 py-1 rounded disabled:opacity-50">
              Topup
            </button>
          </div>
        </div>

        <div className="bg-white p-4 rounded shadow">
          <h2 className="font-semibold mb-2">Wallets ({wallets.length})</h2>
          <ul className="space-y-1 text-sm">
            {wallets.map((w) => (
              <li key={w.address} className="flex justify-between">
                <span className="font-mono">{w.address}</span>
                <span>{w.balance}</span>
              </li>
            ))}
          </ul>
        </div>

        <div className="bg-white p-4 rounded shadow">
          <h2 className="font-semibold mb-2">Log</h2>
          <ul className="text-xs font-mono space-y-1">
            {log.map((l, i) => (
              <li key={i}>{l}</li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  )
}
