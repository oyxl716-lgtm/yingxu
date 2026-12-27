const INDEX_MODES=['normal','fine'];
const EDIT_MODES=['fast','economy','balanced','precision'];
const indexMode=value=>INDEX_MODES.includes(value)?value:'fine';
const editMode=value=>EDIT_MODES.includes(value)?value:'fast';
const subtitleMode=value=>['fast','balanced','economy'].includes(editMode(value));
function editingPolicy(value){
  const mode=editMode(value);
  return mode==='economy'?{mode,video:false,candidates:6,clipTopK:6,expand:false,recoveryAttempts:0,reviewAccepted:false}:
    mode==='precision'?{mode,video:true,candidates:12,clipTopK:16,expand:true,recoveryAttempts:3,reviewAccepted:true}:
      {mode,video:true,candidates:8,clipTopK:10,expand:true,recoveryAttempts:2,reviewAccepted:false};
}
function samplingPlan(value,duration){
  return indexMode(value)==='normal'?Math.min(72,Math.max(6,Math.ceil(duration/36))):Math.min(144,Math.max(12,Math.ceil(duration/18)));
}
module.exports={indexMode,editMode,subtitleMode,editingPolicy,samplingPlan};
