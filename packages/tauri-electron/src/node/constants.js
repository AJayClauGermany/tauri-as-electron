/**
 * Node's deprecated `constants` module: os.constants (dlopen, errno,
 * signals, priority) and fs.constants in one object, with Linux's values.
 * Its crypto constants (`SSL_OP_*`, `RSA_*`, `ENGINE_*`, …) are not here.
 */
import { constants as osConstants } from './os.js'
import { constants as fsConstants } from './fs.js'

// Linux values of what os.constants here does not list.
const DLOPEN = { RTLD_LAZY: 1, RTLD_NOW: 2, RTLD_GLOBAL: 256, RTLD_LOCAL: 0, RTLD_DEEPBIND: 8 }
const ERRNO = {
  EBADMSG: 74, EDESTADDRREQ: 89, EDOM: 33, EDQUOT: 122, EIDRM: 43, EILSEQ: 84, EINPROGRESS: 115, EMSGSIZE: 90, EMULTIHOP: 72,
  ENETRESET: 102, ENODATA: 61, ENOLCK: 37, ENOLINK: 67, ENOMSG: 42, ENOPROTOOPT: 92, ENOSR: 63, ENOSTR: 60, EOPNOTSUPP: 95,
  EOVERFLOW: 75, EPROTO: 71, EPROTONOSUPPORT: 93, EPROTOTYPE: 91, ESTALE: 116, ETIME: 62, EWOULDBLOCK: 11,
}

const constants = Object.freeze({
  ...DLOPEN,
  ...ERRNO,
  ...osConstants.dlopen,
  ...osConstants.errno,
  ...osConstants.priority,
  ...osConstants.signals,
  ...fsConstants,
})

export default constants
