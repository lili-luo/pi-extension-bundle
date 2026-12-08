/**
 * Local LLM request, stream, usage, and error types so the Devin ACP runtime
 * stays self-contained with only Pi peer dependencies.
 * @module pi-devin-acp/llm-types
 */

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
           providerRetryAfterMs         
                    cause          

  constructor(
    message        ,
    code        ,
    options                                                                  ,
  ) {
    const cause = options && 'cause' in options ? options.cause : undefined
    super(message, cause !== undefined ? { cause } : undefined)
    this.name = 'LlmError'
    this.code = code
    if (cause !== undefined) this.cause = cause
    if (options?.providerRetryAfterMs !== undefined) {
      this.providerRetryAfterMs = options.providerRetryAfterMs
    }
  }

  /** Structured failure metadata for callers, stream retries, and tests. */
  get failure()             {
    return this.providerRetryAfterMs !== undefined
      ? { message: this.message, code: this.code, providerRetryAfterMs: this.providerRetryAfterMs }
      : { message: this.message, code: this.code }
  }
}

/** Image reference metadata carried by an image content block. */
                                     
                      
               
                
                   
 

/** Canonical content block inside a request or streamed response. */
                          
                                  
                                                           
                                                                                                 
                                                                                                            
                                                          
                                               
                                              

/** Message provenance metadata used to identify the provider's own turns. */
                                
               
                   
                
                 
                
                    
                        
 

/** Canonical request message handed to {@link DevinRuntime.stream}. */
                            
                                                                                    
                                                                                  
                                                                                       
                                                                                                                         
                                                                                       

/** Tool schema passed to the proxy chat encoder. */
                             
              
                     
                                     
                        
 

/** Request options handed to {@link DevinRuntime.stream}. */
                                  
                  
               
                 
                                     
                               
                          
                    
                  
              
                      
 

/** Disjoint per-step token usage counters. */
                             
                     
                      
                          
                           
                          
                     
 

/** Terminal reason reported on a `finish` stream chunk. */
                          
                    
                          
                          
                                            
                                          

/** Alias for {@link FinishReason}. */
                                             

/** Streaming chunk yielded by {@link DevinRuntime.stream}. */
                         
                                                                                         
                                                       
                                                            
                                                                                                
                                                             
                                        
                                            


//# sourceURL=../src/llm-types.ts