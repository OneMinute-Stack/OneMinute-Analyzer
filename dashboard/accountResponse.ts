export async function accountResponse(response:Response):Promise<{url?:string;state?:string;error?:string}>{
 if(response.status===404||response.status===405)throw Error('Restart OneMinute Analyzer to enable account connections, then try again.');
 let result:any;
 try{result=await response.json();}catch{throw Error('The sign-in service returned an empty or invalid response. Restart OneMinute Analyzer and try again.');}
 if(!result||typeof result!=='object'||Array.isArray(result))throw Error('The sign-in service returned an invalid response. Please try again.');
 if(!response.ok)throw Error(typeof result.error==='string'?result.error:'Unable to start sign-in. Please try again.');
 return result;
}
