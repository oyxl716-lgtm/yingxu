// A desktop app may outlive the terminal that launched it. Losing that terminal
// must not turn an otherwise harmless Electron warning into an error dialog.
function protectConsolePipes(streams=[process.stdout,process.stderr]){
  for(const stream of streams)stream.on('error',error=>{
    if(error.code!=='EPIPE')throw error;
  });
}
module.exports={protectConsolePipes};
