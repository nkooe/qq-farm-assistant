const { getState } = require('./state');
const { prepareAction, operate } = require('./actions');
module.exports = { getRanchState: (view, shopId, hostGid) => getState(view, shopId ?? undefined, hostGid ?? undefined), prepareRanchAction: prepareAction, operateRanch: operate,
    clearRanchIllustratedNew: (...args) => require('./book').clearGiantBookNew(...args) };
