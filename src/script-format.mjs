export function parseScriptSummary(text=''){
  const lines=String(text||'').split(/\n+/);
  let original=false,originalQuotes=0,narrationBlocks=0;
  const narrationLines=[];
  for(const raw of lines){
    const line=raw.trim();
    if(!line)continue;
    const marker=/^[【\[（(]?(?:原画|原声|原片对白)[】\]）)]?\s*[:：]?\s*(.*)$/.exec(line);
    if(marker){original=true;if(!marker[1])continue;}
    const value=marker?marker[1]:line;
    const quote=/^(?:([^：:“「]{1,16})[：:]\s*)?[“「](.*)[”」]\s*$/.exec(value);
    if(original&&quote){originalQuotes++;continue;}
    original=false;
    narrationBlocks++;
    narrationLines.push(value);
  }
  return {originalQuotes,narrationBlocks,narrationText:narrationLines.join('\n\n')};
}
