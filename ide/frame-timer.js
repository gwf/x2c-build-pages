// No recurring timer. The IDE requests each wakeup individually.
self.onmessage = ({data:[id, ms]}) => setTimeout(() => postMessage(id), Math.max(4, ms));
