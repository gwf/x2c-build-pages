// The standalone toolchain uses the original filenames. The completed UI
// SDK appends the asset map from sdk.json. Node uses local files directly.
export const assets = Object.create(null);

export async function loadAsset(path, load = fetch) {
  const entry = assets[path];
  const url = new URL(entry?.file ?? path, import.meta.url);
  let options;
  if (entry && url.protocol !== 'file:') {
    url.searchParams.set('sdk', entry.sha256);
    options = {integrity:'sha256-' + entry.sha256};
  }
  const response = await load(url, options);
  if (!response.ok) throw Error('Cannot load ' + path + ' (HTTP ' + response.status + ').');
  if (entry?.encoding !== 'gzip') return response;
  return new Response(response.body.pipeThrough(new DecompressionStream('gzip')),
    {headers:{'Content-Type':'application/wasm'}});
}

Object.assign(assets, {"clang/llvm.core.wasm":{"file":"clang/llvm.core.wasm.gz","bytes":22594270,"sha256":"zEZwzr6f7dbFJ4lEtxCKHP29vBaoP3QzpCIvd3o08Ec=","encoding":"gzip"},"compiler.wasm":{"file":"compiler.wasm","bytes":10857416,"sha256":"w3A3Hw9cQMAp6c4LItvq47NpN2LLOik2E5e0w71vRac="},"interfaces.gz":{"file":"interfaces.gz","bytes":380148,"sha256":"3z+Xo+ef4fFukedA1vJ4y1Ze7kfj6BRaJiIQgxmOG6M="},"sysroot.gz":{"file":"sysroot.gz","bytes":3929157,"sha256":"1EiWic9CRF/U7QOxluwzTfnq1dsGkHUIff3JVP1vdZc="},"clang/llvm.core2.wasm":{"file":"clang/llvm.core2.wasm","bytes":37626,"sha256":"lgwybrm123rtvBaVQEIVh6LT8/+YfpPWrVtNpDQw/9Q="},"clang/llvm.core3.wasm":{"file":"clang/llvm.core3.wasm","bytes":5458,"sha256":"Y2gMBDGSq6xHALvaanjkwZsTn6CGsehy0caRXTekKKg="},"clang/llvm.core4.wasm":{"file":"clang/llvm.core4.wasm","bytes":787,"sha256":"9UTcnMRviKDyLRuDmk+whT3OLW4jHYgL0ZdUxZpaI00="},"clang/llvm-resources.tar":{"file":"clang/llvm-resources.tar","bytes":1024,"sha256":"X3C/GKCGAHAW6UiwSu07ghA6Nr6kF1W2zd+vEKzjxu8="},"ui/headers.gz":{"file":"ui/headers.gz","bytes":191747,"sha256":"EaonsfV4lrbZUerjzkL6HloewuovexcqvrmZXQgcW5I="},"ui/interfaces.gz":{"file":"ui/interfaces.gz","bytes":517126,"sha256":"vqOYEf7+JMmCZp7CMb9pDPts9biYeOB7SSgpvMu7/Rs="},"ui/helper.gz":{"file":"ui/helper.gz","bytes":335858,"sha256":"5cG+E7lYpMzCXb31PLqCQk2Zm2SPCVTYm7u3BcLiQT0="},"ui/libraries.gz":{"file":"ui/libraries.gz","bytes":6726234,"sha256":"otKr+8EI9MTkEaQzNysYgQG1c7KMRoycl6/R/RLxxXU="}});
