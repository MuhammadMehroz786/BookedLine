'use strict';
// Per-client billing placeholder. No payment provider is called.

const store = require('./store');
const accounts = require('./accounts');

const MESSAGE = 'Per-client billing is not connected. This is a placeholder: nothing is charged and no payment provider is integrated.';

async function shopRow(user) {
  const calls = await store.listCalls(user.id, { limit: 500 });
  return {
    id: user.id,
    name: user.data?.name || user.data?.onboarding?.businessName || user.email,
    email: user.email,
    plan: 'unbilled',
    calls: calls.length,
    status: 'placeholder',
  };
}

async function view({ actor, user, actingAsShop }) {
  if (accounts.isAgency(actor) && !actingAsShop) {
    const shops = await store.listUsersByAgency(actor.id);
    const clients = [];
    for (const shop of shops) clients.push(await shopRow(shop));
    return { provider: null, integrated: false, status: 'placeholder', message: MESSAGE, clients };
  }
  return { provider: null, integrated: false, status: 'placeholder', message: MESSAGE, clients: [await shopRow(user)] };
}

module.exports = { MESSAGE, view };
