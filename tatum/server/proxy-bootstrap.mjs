// Must stay first — ESM runs every import before the body.
import { setGlobalDispatcher, Agent } from 'undici'
setGlobalDispatcher(new Agent({ connect: { timeout: 10000 } }))
