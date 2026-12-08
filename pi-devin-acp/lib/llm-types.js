/**
 * Local LLM request, stream, usage, and error types so the Devin ACP runtime
 * stays self-contained with only Pi peer dependencies.
 * @module pi-devin-acp/llm-types
 */

import { randomUUID } from 'node:crypto'

/** Branded identifier of one tool call issued by the model. */
                                                                    

/**
 * Brand a raw string as a {@link ToolCallId}.
 * @param id - raw tool call id.
 * @returns the branded id.
 */
export function ToolCallId(id        )             {
  return id              
}

/** Structured failure payload carried on error finish chunks and {@link LlmError}. */
                             
                 
              
                 
                               
 

/** Structured provider or transport error carrying a stable failure code. */
export class LlmError extends Error {
           code        
           status         
           providerRetryAfterMs         
                    cause          

  constructor(
    message        ,
    code        ,
    options                                                                                   ,
  ) {
    const cause = options && 'cause' in options ? options.cause : undefined
    super(message, cause !== undefined ? { cause } : undefined)
    this.name = 'LlmError'
    this.code = code
    if (cause !== undefined) this.cause = cause
    if (options?.status !== undefined) {
      this.status = options.status
    }
    if (options?.providerRetryAfterMs !== undefined) {
      this.providerRetryAfterMs = options.providerRetryAfterMs
    }
  }

  /** Structured failure metadata for callers, stream retries, and tests. */
  get failure()             {
    return {
      message: this.message,
      code: this.code,
      ...(this.status !== undefined ? { status: this.status } : {}),
      ...(this.providerRetryAfterMs !== undefined ? { providerRetryAfterMs: this.providerRetryAfterMs } : {}),
    }
  }
}

/** Image reference metadata carried by an image content block. */
                                     
                      
               
                
                   
 

/** Canonical content block inside a request or streamed response. */
                          
                                  
                                                           
                                                                                                 
                                                                                                            
                                                          
                                               
                                              

/** Tool-call block produced inside an assistant turn. */
                                                                        

/** Message provenance metadata used to identify the provider's own turns. */
                                
               
                   
                
                 
                
                    
                        
 

/** Canonical request message handed to {@link DevinRuntime.stream}. */
                            
                                                                                    
                                                                                  
                                                                                       
                                                                                                                         
                                                                                       

/** Create one identified user-role message. */
export function createUserMessage(input                                                              )                 {
  return {
    id: randomUUID(),
    role: 'user',
    content: [...input.content],
    ...(input.source !== undefined ? { source: input.source } : {}),
  }
}

/** Create one identified assistant-role message. */
export function createAssistantMessage(input                                                              )                 {
  return {
    id: randomUUID(),
    role: 'assistant',
    content: [...input.content],
    ...(input.source !== undefined ? { source: input.source } : {}),
  }
}

/** Create one identified tool-result message answering `callId`. */
export function createToolResultMessage(input                                                                        )                 {
  return {
    id: randomUUID(),
    role: 'tool',
    toolCallId: input.callId,
    content: [...input.content],
    isError: input.isError,
    source: { kind: 'tool', callId: input.callId },
  }
}

/** Tool schema passed to the proxy chat encoder. */
                             
              
                     
                                     
                        
 

/** Request options handed to {@link DevinRuntime.stream}. */
                                  
                  
               
                 
                                     
                               
                          
                    
                  
              
                      
 

/** Disjoint per-step token usage counters. */
                             
                     
                      
                          
                           
                          
                     
 

/** Terminal reason reported on a `finish` stream chunk. */
                          
                    
                          
                          
                                            
                                          

/** Alias for {@link FinishReason}. */
                                             

/** Streaming chunk yielded by {@link DevinRuntime.stream}. */
                         
                                                                                         
                                                       
                                                            
                                                                                                
                                                             
                                        
                                            


//# sourceURL=../src/llm-types.ts