'use strict';

// test/from-cua.test.js — covers the from-cua effector registration + the
// OFFLINE-HONESTY contract. Each cua_* tool must return a clear { ok:false }
// with the adapter's hint when cua-driver is not ONLINE, instead of
// fabricating success. The test never starts the real binary — it asserts the
// offline behavior that matters: the brain gets a truthful signal it can
// fall back from, never a silent no-op. Mirrors the adapter test's style.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

describe('effectors/from-cua — registration', function() {
  // The surface is pinned by NAME, not by count, so that adding a tool is a
  // deliberate edit here. It grew from 4 to 10 when the read-only trio
  // (list_apps / health_report / get_accessibility_tree) and the semantic acts
  // (set_value / press_key / type_text) landed — every one of them has to be
  // tiered in tiers.js and classified in the adapter's input gate, and this
  // list is the checklist that makes forgetting either visible.
  it('registerFromCua registers the expected cua_* tools', function() {
    var registered = [];
    var fakeHub = {
      register: function(tool) { registered.push(tool); }
    };
    var fromCua = require('../src/core/effectors/from-cua');
    var out = fromCua.registerFromCua(fakeHub);
    assert.equal(out.count, 14);
    assert.equal(registered.length, 14);
    // effectorFromTool wraps the tool into the canonical Effector shape whose
    // identifier field is .id (adapter.js:12), so assert against that.
    var ids = registered.map(function(t) { return t.id; }).sort();
    assert.deepEqual(ids, [
      'cua_bring_to_front',
      'cua_click',
      'cua_double_click',
      'cua_drag',
      'cua_get_accessibility_tree',
      'cua_get_window_state',
      'cua_health_report',
      'cua_list_apps',
      'cua_list_windows',
      'cua_press_key',
      'cua_right_click',
      'cua_scroll',
      'cua_set_value',
      'cua_type_text'
    ]);
  });

  it('cua_click is marked danger:true (state-changing)', function() {
    var fromCua = require('../src/core/effectors/from-cua');
    var click = fromCua.TOOLS.filter(function(t) { return t.name === 'cua_click'; })[0];
    assert.equal(click.danger, true);
  });
});

describe('effectors/from-cua — OFFLINE HONESTY', function() {
  // Without startCuaDriver(), the adapter is OFFLINE by default (the
  // side-effect-free require guarantee covered in cua-driver-adapter.test.js).
  // Every cua_* tool must surface that as ok:false with a string hint, never
  // ok:true — that is the exact "reported success it didn't earn" bug this
  // module was written to prevent.

  it('cua_list_windows returns ok:false with a hint while offline', async function() {
    var fromCua = require('../src/core/effectors/from-cua');
    var list = fromCua.TOOLS.filter(function(t) { return t.name === 'cua_list_windows'; })[0];
    var r = await list.fn({});
    assert.equal(r.ok, false);
    assert.equal(typeof r.result, 'string');
    assert.ok(r.result.indexOf('cua-driver') !== -1, 'hint should reference cua-driver');
  });

  it('cua_bring_to_front returns ok:false with a hint while offline', async function() {
    var fromCua = require('../src/core/effectors/from-cua');
    var front = fromCua.TOOLS.filter(function(t) { return t.name === 'cua_bring_to_front'; })[0];
    var r = await front.fn({ pid: 1234 });
    assert.equal(r.ok, false);
    assert.equal(typeof r.result, 'string');
  });

  it('cua_get_window_state returns ok:false with a hint while offline', async function() {
    var fromCua = require('../src/core/effectors/from-cua');
    var state = fromCua.TOOLS.filter(function(t) { return t.name === 'cua_get_window_state'; })[0];
    var r = await state.fn({ pid: 1234 });
    assert.equal(r.ok, false);
    assert.equal(typeof r.result, 'string');
  });

  it('cua_click returns ok:false with a hint while offline', async function() {
    var fromCua = require('../src/core/effectors/from-cua');
    var click = fromCua.TOOLS.filter(function(t) { return t.name === 'cua_click'; })[0];
    var r = await click.fn({ element_index: 0, pid: 1234 });
    assert.equal(r.ok, false);
    assert.equal(typeof r.result, 'string');
  });

  it('the four pointer acts return ok:false with a hint while offline', async function() {
    var fromCua = require('../src/core/effectors/from-cua');
    var calls = {
      cua_double_click: { pid: 1234, element_index: 0, window_id: 77 },
      cua_right_click: { pid: 1234, element_index: 0, window_id: 77 },
      cua_drag: { pid: 1234, from_x: 1, from_y: 1, to_x: 2, to_y: 2 },
      cua_scroll: { pid: 1234, direction: 'down' },
    };
    for (var name of Object.keys(calls)) {
      var tool = fromCua.TOOLS.filter(function(t) { return t.name === name; })[0];
      var r = await tool.fn(calls[name]);
      assert.equal(r.ok, false, name + ' must not report success while OFFLINE');
      assert.equal(typeof r.result, 'string');
      assert.match(r.result, /cua-driver is OFFLINE/, name + ' must name the offline state');
    }
  });
});
