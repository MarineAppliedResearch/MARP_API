/* Draws the API reference from this server's own description of itself. */
window.addEventListener('load', () => {
  window.SwaggerUIBundle({
    url: '/openapi.json', dom_id: '#swagger-ui', deepLinking: true, docExpansion: 'list', defaultModelsExpandDepth: -1,
    presets: [window.SwaggerUIBundle.presets.apis], validatorUrl: null,
  });
});
