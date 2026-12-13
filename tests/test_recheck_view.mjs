import test from "node:test";
import assert from "node:assert/strict";
import { answerPage, historyPage, recheckView } from "../heimdall/web/views.js";
import { surveySubject } from "../heimdall/web/survey-tool.js";

const source = { target:{target_id:"NASA-02",name:"Named object"}, investigation_id:"tinv:NASA-02:11223344",
  status:{execution:"COMPLETED"},data_origin:"REAL",config_hash:"old",methods_version:"a",measurements:[{obs_id:"1",status:"MEASURED"}] };
const snapshot = {...source, investigation_id:"tinv:NASA-02:abbacafe", config_hash:"new",methods_version:"b",
  recheck:{parent:source.investigation_id,scope:"Same observations",measurement_methods_version:"a",analysis_methods_version:"b"}};
const versions = {latest_usable:source.investigation_id,current_config_hash:"new",current_methods_version:"b",
  versions:[{...snapshot,recheck_of:source.investigation_id},source]};

test("a recheck stays separate from an acquisition and shares the original survey position", () => {
  const base = {doc:snapshot,versions,panelErrors:{}};
  const view = answerPage(base);
  assert.match(view,/Local recheck/);
  assert.match(view,/Compare versions/);
  assert.doesNotMatch(view,/older immutable version|viewing a pinned version|data-action="recheck"|undefined/);
  assert.equal(surveySubject(base,null,{}).query.version,source.investigation_id);
  assert.match(historyPage(base),/Recheck of tinv:NASA-02:11223344/);
});

test("recheck only offers a saved result matching both current settings and method", () => {
  assert.match(recheckView(source,versions),/Open rechecked measurements/);
  assert.match(recheckView(source,{...versions,current_config_hash:"changed"}),/data-action="recheck"/);
  assert.match(recheckView(source,{...versions,current_methods_version:"changed"}),/data-action="recheck"/);
  assert.equal(recheckView({...source,status:{execution:"BLOCKED"}},versions),"");
  assert.equal(recheckView({...source,measurements:[]},versions),"");
});

test("limited result opens available readings directly and preserves classification", () => {
  const state={doc:source,panelErrors:{},claims:{headline_claim:"c",claims:[{claim_id:"c",claim_type:"NOT_ASSESSABLE",
    method_validation:"UNVALIDATED_ON_REAL_DATA"}],reading:{title:"Apparent motion",text:"A single visit.",claim_id:"c",
      available:[{chart:"spectrum",title:"Inspect the spectrum",detail:"7 usable readings"}]}}};
  assert.match(answerPage(state),/data-action="chart" data-id="spectrum".*7 usable readings/);
  assert.match(answerPage(state),/NOT_ASSESSABLE/);
});
