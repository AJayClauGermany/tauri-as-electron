// `cluster` under the webpack / rspack plugin. CommonJS, because Node's
// require() of it is the module value itself (an EventEmitter), not an
// ES module namespace.
module.exports = require('../src/node/cluster.js').default
