const NON_DIALOGUE_SPEAKERS=/^(?:旁白|解说|解说词|画外音|文案|注|备注|提示)$/;

export function parseScriptSummary(text=''){
  const lines=String(text||'').split(/\n+/);
  let original=false,expectingFirstLine=false,originalQuotes=0,narrationBlocks=0;
  const narrationLines=[],originalLines=[];
  for(const raw of lines){
    const line=raw.trim();
    if(!line)continue;
    const wrappedMarker=/^[【\[（(]\s*(?:原画|原声|原片对白|原片原声)\s*[：:]\s*(.*?)\s*[】\]）)]$/.exec(line);
    const marker=wrappedMarker
      ?[line,wrappedMarker[1]]
      :/^(?:[【\[（(](?:原画|原声|原片对白|原片原声)[】\]）)]\s*[:：]?|(?:原画|原声|原片对白|原片原声)\s*(?:[:：]|$))\s*(.*)$/.exec(line);
    if(marker){original=true;expectingFirstLine=!marker[1];if(!marker[1])continue;}
    const value=(marker?marker[1]:line).trim();
    const quote=/^(?:([^：:，,。！？!?、；;“「"'『\s][^：:，,。！？!?、；;“「"'『]{0,15})[：:]\s*)?(?:[“「『](.*)[”」』]|"(.*)"|'(.*)')\s*$/.exec(value);
    if(original&&quote&&!NON_DIALOGUE_SPEAKERS.test((quote[1]||'').trim())){
      const spoken=(quote[2]??quote[3]??quote[4]??'').trim();
      if(spoken){originalQuotes++;originalLines.push(spoken);expectingFirstLine=false;continue;}
    }
    const speakerLine=original?/^([^：:，,。！？!?、；;“「"'『\s][^：:，,。！？!?、；;“「"'『]{0,15})[：:]\s*(.+)$/.exec(value):null;
    if(original&&speakerLine&&!NON_DIALOGUE_SPEAKERS.test(speakerLine[1].trim())){
      originalQuotes++;originalLines.push(speakerLine[2].trim());expectingFirstLine=false;continue;
    }
    if(original&&(marker||expectingFirstLine)&&!/^旁白[：:]|^解说[：:]/.test(value)){
      originalQuotes++;originalLines.push(value);expectingFirstLine=false;continue;
    }
    original=false;
    expectingFirstLine=false;
    narrationBlocks++;
    narrationLines.push(value);
  }
  const count=lines=>lines.reduce((total,line)=>total+[...line.replace(/\s/g,'')].length,0);
  const narrationChars=count(narrationLines),originalChars=count(originalLines);
  return {originalQuotes,narrationBlocks,narrationText:narrationLines.join('\n\n'),narrationChars,originalChars,totalChars:narrationChars+originalChars};
}

export function extractWordCountFromPrompt(text=''){
  const src=String(text||'');
  for(const m of src.matchAll(/(\d{3,5})\s*[~～\-—到至]\s*(\d{3,5})\s*字/g)){
    const min=Number(m[1]),max=Number(m[2]);
    if(min>=300&&max>=min&&max<=20000)return {label:`${min}-${max}`,min,max};
  }
  const hits=[];
  for(const m of src.matchAll(/(?:目标|旁白|总字数|字数|每集|单集|一篇|控制在|约|写到|写足|保持在|大约|大概|不少于|至少)?\s*(\d{3,5})\s*字/g)){
    const n=Number(m[1]);
    if(n>=300&&n<=20000)hits.push({n,explicit:m[0].trim().length>String(m[1]).length+1});
  }
  if(!hits.length)return null;
  const preferred=hits.find(h=>h.explicit&&h.n>=400)||hits.filter(h=>h.n>=400).sort((a,b)=>b.n-a.n)[0]||hits[0];
  return {label:String(preferred.n),min:Math.round(preferred.n*0.95),max:Math.round(preferred.n*1.1)};
}
