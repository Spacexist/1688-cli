"use strict";

// The style and trend child fields can coexist. Applying one must not replace the other.
const styleGroups=rules=>rules?.attributes?.find(a=>a.id==="p-18066441")?.styleGroups;
function withStyle(rules,groups,style){
  if(!groups||!rules)return rules;
  const group=groups.find(g=>g.parents.includes(style));
  const attributes=rules.attributes.filter(a=>a.id!=="p-18066441-401");
  const at=attributes.findIndex(a=>a.id==="p-18066441");
  if(group && at>=0)attributes.splice(at+1,0,{id:"p-18066441-401",label:"风格",required:true,
    custom:false,multiple:false,options:group.options});
  return {...rules,attributes};
}
function styleIssue(groups,attrs=[]){
  if(!groups)return;
  const parent=attrs.find(a=>a.name==="风格分类")?.value;
  const value=attrs.find(a=>a.name==="风格")?.value;
  const child=groups.find(g=>g.parents.includes(parent));
  if(child && !child.options.some(([,text])=>text===value))return "请选择“"+parent+"”下的风格。";
  if(!child && value)return "当前风格分类不含风格，请清除旧值。";
}
module.exports={styleGroups,withStyle,styleIssue};
