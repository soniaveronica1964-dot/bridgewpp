# Guía: habilitar o deshabilitar plataformas

## Objetivo y alcance

Preparar BridgeWPP para poder dejar fuera de servicio una plataforma completa desde las opciones de Chrome, sin tener que borrar su configuración ni modificar los datos históricos. La primera versión de esta función debe conservar el comportamiento actual: **Ganamos y MultiPanel activas por defecto**.

El interruptor debe controlar la participación de la plataforma en la operación cotidiana de la extensión. No debe borrar cuentas, preferencias, saldos almacenados, movimientos, mapeos de Caja, sufijos ni sesiones. Una plataforma desactivada queda fuera de las consultas y acciones nuevas de la aplicación, pero sus datos históricos siguen disponibles donde corresponda.

La disponibilidad se configura desde las opciones de la extensión. **Apostamos no forma parte de esta implementación**: sólo se podrá agregar cuando exista y esté probada su integración API.

## Estado de implementación

- `enabledPlatforms` se guarda como una preferencia del perfil. Si aún no existe, ambas plataformas se consideran activas para mantener el comportamiento de instalaciones anteriores.
- Las opciones permiten apagar Ganamos o MultiPanel, pero no guardar ambas apagadas. Los sufijos, umbrales, actividad de MultiPanel, destinos y demás preferencias no se borran.
- El service worker valida las operaciones API directas y delegadas, el keepalive de MultiPanel y la sincronización de balances con Caja. La UI oculta acciones, selects y balances de la plataforma inactiva y actualiza los paneles al recibir el cambio.
- Caja exige el mapeo de las plataformas activas; conserva los mapeos ya guardados de las inactivas.
- La configuración de bonos se conserva. Una plataforma apagada no se ofrece como destino de bono específico; el bono doble guardado no puede seleccionarse ni editarse hasta que ambas plataformas estén activas.
- Los movimientos existentes no se filtran ni se reescriben por el cambio de disponibilidad.
- La preferencia no elimina permisos declarados en `manifest.json` ni cancela una operación financiera que ya se haya enviado. Antes de reintentar una operación en curso, hay que confirmar su resultado en la plataforma.

## Hallazgos del código actual

La identidad de plataforma está fijada en muchos puntos y no vive en un único módulo:

| Área | Uso actual y archivos principales |
| --- | --- |
| Preferencias | [options.html](./options.html) y [options.js](./options.js): sufijos actuales y antiguos, umbrales de saldo, destinos remotos, opciones de Caja y actividad de sesión MultiPanel. La mayoría de la configuración del perfil se lee y guarda mediante `stateStorage`; Caja tiene una configuración separada en `chrome.storage.local`. |
| Contacto y operaciones | [content/whatsapp.js](./content/whatsapp.js): busca alias y cuentas, muestra balances y apuestas, permite crear usuarios, restablecer contraseñas, depositar, retirar, intercambiar plataformas y buscar movimientos. Muchos recorridos iteran expresamente sobre `ganamos` y `multipanel`. |
| API y permisos de operación | [background.js](./background.js): valida las solicitudes recibidas y selecciona las APIs de Ganamos o MultiPanel. También maneja sesiones, saldo global, actividad automática de MultiPanel y solicitudes a equipos remotos. |
| Bridge entre perfiles | [content/bridge.js](./content/bridge.js) y [bridge/server.js](./bridge/server.js): las operaciones delegadas vuelven a validarse en el service worker que las ejecuta. La preferencia de perfil se comparte mediante el estado persistente y el principal valida antes de llamar a la API. |
| Historial | `stateStorage.getMovements()` obtiene movimientos del backend; `content/whatsapp.js` arma el filtro por cuentas y presenta la plataforma, incluidos los dos lados de un intercambio. Los movimientos se guardan en el estado persistente y/o en PostgreSQL vía [data-api/server.js](./data-api/server.js). |
| Caja | [caja-sync.js](./caja-sync.js) sincroniza balances globales por plataforma. La UI de opciones exige el mapeo de cada plataforma activa; la sincronización también valida la disponibilidad antes de escribir. |
| Bonos y Estados de WhatsApp | [content/status.js](./content/status.js) detecta bonos por nombre de archivo. El formato doble es Ganamos + MultiPanel y, actualmente, un nombre de plataforma personalizado que no sea Ganamos se interpreta como MultiPanel. Es una dependencia que debe corregirse antes de incorporar Apostamos. |
| Instalación | [manifest.json](./manifest.json) declara el script de captura de sesión de MultiPanel y permisos para sus orígenes. Desactivar una plataforma en preferencias no elimina por sí solo estos permisos ni desregistra un content script. |

Por esta dispersión, esconder botones en la interfaz sería insuficiente: una llamada ya construida, un mensaje del bridge o una alarma todavía podría llegar al código API.

## Regla funcional propuesta

### Estado persistente

Usar una única preferencia de disponibilidad, por ejemplo:

```js
enabledPlatforms: {
  ganamos: true,
  multipanel: true
}
```

- Si la clave no existe —instalaciones actuales—, interpretarla como **ambas activas**. Esto evita que una actualización cambie el comportamiento existente.
- Guardarla con el mecanismo de preferencias del perfil (`stateStorage`) si debe aplicarse a los perfiles emparejados del mismo workspace. No duplicar la decisión en una clave local de Chrome: el bridge ejecuta operaciones en el perfil principal y los secundarios tienen que conocer la misma disponibilidad.
- Conservar las claves de sufijos, umbrales, actividad, destinos remotos, bonos y demás opciones aunque la plataforma quede inactiva.
- Mantener la configuración de Caja en su almacenamiento actual y no eliminar mapeos al desactivar una plataforma.
- Tratar la disponibilidad como una preferencia distinta de **“plataforma caída”**: deshabilitada significa que no se usa; caída significa que sigue habilitada, pero temporalmente no se consulta.
- Validar tanto al guardar como al ejecutar. Rechazar una configuración incompleta/mal formada con un error visible y evitar que quede guardada una configuración sin plataformas activas.

Para Apostamos, no habilitar ni presentar acciones operativas hasta que exista una integración funcional. Cuando se incorpore, su valor inicial recomendado es desactivado, hasta que se verifiquen API y configuración. No hacer que MultiPanel y Apostamos sean mutuamente excluyentes: la decisión es independiente por plataforma.

### Invariante de seguridad funcional

Debe quedar siempre **al menos una plataforma operativa**. El formulario deshabilita el último interruptor activo y muestra el motivo; el service worker valida la misma regla para impedir que una solicitud directa evite la UI. Si una preferencia recibida del almacenamiento o del bridge no cumple el contrato, no se debe tratar como una respuesta válida ni lanzar operaciones con una disponibilidad inventada.

La selección es una preferencia de participación, no una operación de migración. Desactivar MultiPanel **no** convierte sus cuentas, operaciones ni movimientos en Ganamos o Apostamos.

## Qué debe desaparecer y qué debe conservarse

### Debe quedar fuera de la experiencia operativa

Al desactivar una plataforma, recalcular la UI y dejar de incluirla en:

- Botones y selectores para elegir plataforma en balances, depósitos, retiros, altas, reseteo de contraseña y búsquedas.
- Opciones de selección de origen/destino de intercambio. El intercambio requiere dos plataformas activas y cuentas compatibles; con una sola plataforma activa se ocultan su botón y su flujo, sin sustituirlo por una operación de depósito o retiro.
- Filas de balance de agente y de usuario, errores/reintentos, ranking de balances, apuestas deportivas, retiros pendientes, alertas de umbral y estados de plataforma caída correspondientes.
- Consultas de API nuevas: búsqueda, balance, apuestas, escritura financiera y cambios de contraseña, tanto locales como delegados a otro equipo.
- Sincronizaciones automáticas de balance de esa plataforma hacia Caja.
- Tareas programadas de MultiPanel, incluidas las alarmas de actividad automática. Desactivarla no debe disparar un depósito/retiro de mantenimiento ni programar nuevas operaciones.
- Indicadores de usuario en el contacto que correspondan a esa plataforma, incluidos el alias, el saldo, la selección de cuenta, acciones y preferencias visibles asociadas al alias.

El cambio debe actualizar pestañas de WhatsApp ya abiertas cuando reciben el nuevo estado. Si alguna parte del DOM no puede reconstruirse en caliente, la guía de opciones debe indicarlo y pedir recargar WhatsApp, no dejar una interfaz que ofrezca acciones bloqueadas silenciosamente.

### Debe conservarse

- **Historial de movimientos del usuario**, incluido el selector/filtro de plataforma y la identificación explícita de movimientos MultiPanel. La excepción aplica a movimientos individuales y a intercambios donde MultiPanel sea origen o destino. No filtrarlos por las plataformas actualmente activas.
- Los registros en almacenamiento local/PostgreSQL y sus `accountIds`, `platform`, `fromPlatform` y `toPlatform`. No hacer backfill que cambie su plataforma ni borrar registros al apagar o encender una plataforma.
- Sufijos actuales y antiguos, umbrales de balance, ajustes por cuenta, configuración de bono, sesión de MultiPanel y nombre de usuario de prueba, mapeos Caja y sufijos por destino remoto.
- La configuración guardada de la plataforma en las opciones. Se puede marcarla como inactiva y explicar que sus valores se conservan, pero no borrar ni sobrescribir esos valores al guardar el formulario.
- Herramientas globales no ligadas exclusivamente a una plataforma, por ejemplo el historial, respaldos, preferencias compartidas y automatizaciones de Estados de WhatsApp, salvo la parte del bono que sea específicamente de la plataforma apagada.

El guardado y la lectura del historial son cuestiones distintas: una cuenta puede no aparecer en la vista operativa por estar deshabilitada y aun así debe servir para filtrar y rotular sus movimientos históricos.

## Puntos de integración y riesgos particulares

### Operaciones y validación de API

`executeApiMessage()` en `background.js` es una barrera obligatoria: debe rechazar con un error claro cualquier solicitud cuyo `platform` esté deshabilitado, incluso si el mensaje llega desde una pestaña obsoleta, un popup o el bridge. Aplicar el control también a solicitudes de saldo de agente y top users, que no siempre llevan el mismo campo `platform` que una acción de usuario.

Los flujos de creación remota necesitan la misma validación antes de enviar la solicitud y en el equipo que la recibe. Los destinos conservan sus sufijos y políticas propias, pero un destino habilitado no puede reactivar una plataforma apagada globalmente.

No intentar cancelar a ciegas una petición financiera que ya se envió. Al apagar durante una operación, bloquear la siguiente acción/solicitud y advertir que cualquier operación en curso debe confirmarse en la plataforma antes de reintentarla. Es especialmente importante para depósitos pendientes de verificación e intercambios parciales.

### Bridge y perfiles emparejados

El perfil secundario tiene UI, pero el perfil principal suele ejecutar la API. Por eso:

1. Publicar y propagar el estado de disponibilidad siguiendo el patrón de configuración compartida ya usado por Bridge.
2. Actualizar la interfaz y las búsquedas en perfiles secundarios al cambiar la preferencia.
3. Validar otra vez en el perfil principal justo antes de ejecutar la operación. No confiar en que el secundario ocultó el botón.
4. Mantener la política consistente entre perfiles del mismo workspace, también después de reiniciar el bridge, Chrome o el service worker.

Si el bridge no puede obtener la configuración válida, no debe convertir el error en “ambas habilitadas”. Debe comunicar el error y no despachar una operación cuya elegibilidad no pudo verificar.

### Actividad y sesión de MultiPanel

La opción de keepalive es financiera: al desactivar MultiPanel se debe detener la programación de alarmas y evitar nuevos ciclos, además de ocultar su UI operativa. La sesión y el usuario de prueba permanecen guardados para una futura reactivación. Al volver a habilitarla, respetar su checkbox previo; no encender la actividad automática sólo porque la plataforma volvió a estar activa.

### Bonos

La configuración del bono activo es compartida y puede ser global, específica o doble. Al apagar una plataforma:

- No aplicar a esa plataforma un bono específico o la mitad de un bono doble.
- Conservar la configuración almacenada para que pueda restaurarse al reactivar.
- No reinterpretar un nombre de archivo `Apostamos 25%` como MultiPanel. El parser de [content/status.js](./content/status.js) hoy asigna los nombres personalizados a MultiPanel; los formatos futuros deben reconocer explícitamente su plataforma.
- Un cambio de disponibilidad no debe cambiar silenciosamente el tipo o los porcentajes guardados del bono. Si la configuración activa ya no es compatible con las plataformas habilitadas, informar que no puede aplicarse hasta corregirla o reactivar la plataforma.

### Caja

El panel de Caja guarda identificadores y nombres de plataformas que no deben perderse al apagar una integración. En cambio, la validación y la ejecución de sincronización deben considerar sólo las plataformas habilitadas: un mapeo de MultiPanel inactivo no debería bloquear la sincronización de Ganamos. Cuando se habilite Apostamos, la asignación de su `plataforma_id` y la escritura del balance requerirán su propia implementación; no reutilizar el ID de MultiPanel como sustituto.

### Movimientos y datos asociados

No modificar los filtros históricos para que usen `enabledPlatforms`. Verificar expresamente:

- El historial de movimientos del usuario presenta y filtra movimientos MultiPanel aunque esté desactivado.
- Los intercambios muestran las etiquetas de las dos plataformas originales.
- El historial general y la revisión de operaciones pendientes no desaparecen por cambiar la disponibilidad.
- Los movimientos existentes no se reasignan a la única plataforma que quede activa.

Los ajustes por cuenta tienen claves que incluyen `platform` y username; ocultar una plataforma no debe eliminarlos ni volverlos ajustes de otra cuenta.

### Permisos y scripts de contenido

La preferencia de disponibilidad controla el comportamiento, pero no reduce automáticamente los permisos permanentes de `manifest.json`. El script de sesión `content/multipanel.js` debe dejar de publicar/actualizar sesiones cuando MultiPanel esté desactivado. Aun así, conservar en opciones la sesión capturada; no asumir que cambiar el toggle ya elimina permisos, cookies o sesiones del sitio.

## Implementación y trabajo futuro

1. **Verificar perfiles emparejados.** Confirmar que el estado persistido es el mismo en principal y secundario al desactivar, reactivar y reiniciar el bridge; una operación antigua no debe ser aceptada por el principal.
2. **Probar en datos de prueba.** Verificar ambos estados (sólo Ganamos y sólo MultiPanel), reinicios, Caja sin mapeo de la plataforma inactiva, y que el historial siga mostrando movimientos MultiPanel e intercambios originales.
3. **Incorporar Apostamos por separado.** Cuando estén disponibles el contrato API y sus datos, implementar y probar su adaptador antes de incluirla en las opciones. Revisar expresamente los flujos que hoy asumen que cualquier plataforma no Ganamos es MultiPanel (etiquetas, bonos, sufijos, fallback y serializers). No reutilizar el identificador de Caja de MultiPanel.
4. **Desplegar gradualmente.** Las instalaciones sin preferencia quedan con ambas plataformas activas. Antes de reactivar una plataforma, verificar su sesión, mapeo y primera operación.

## Criterios de aceptación

- En un perfil actualizado sin `enabledPlatforms`, Ganamos y MultiPanel siguen operando como hasta ahora sin pedir configuración nueva.
- Se pueden apagar Ganamos o MultiPanel individualmente, pero nunca guardar ambas apagadas. El servicio rechaza también el intento equivalente por mensaje directo.
- Con MultiPanel apagado no aparecen sus balances, alias, botones ni opciones operativas; tampoco se emiten llamadas API, sincronizaciones de su balance a Caja ni nuevas operaciones de keepalive.
- El bridge no puede ejecutar en el principal una operación de MultiPanel que un secundario o una pestaña vieja haya intentado enviar después del cambio.
- Sus sufijos, umbrales, sesión, usuario de prueba, mapeos Caja y preferencias por cuenta siguen guardados, no se aplican mientras está desactivado y reaparecen al reactivarlo.
- Los movimientos históricos de MultiPanel y los intercambios relacionados siguen visibles, correctamente etiquetados y filtrables. No cambian de plataforma ni de cuenta.
- Desactivar una plataforma no convierte un error de API en un saldo cero, no silencia un fallo de configuración y no muestra una operación como exitosa.
- La decisión se persiste en el perfil y la UI de WhatsApp reacciona al cambio. La propagación y reinicio en perfiles emparejados deben verificarse durante las pruebas de integración.
- Una operación que estuviera en curso al apagar no se repite automáticamente ni se presenta como cancelada si la API pudo haberla procesado.
- Apostamos no se muestra como operativa ni participa en lógica de otra plataforma antes de que su adaptador API esté implementado y probado.

## Conclusión

La funcionalidad es viable, pero no es un cambio únicamente visual: es una política de disponibilidad que cruza UI, validación del service worker, bridge, sincronización con Caja y tareas automáticas. El límite más importante es separar **plataformas disponibles para operar ahora** de **plataformas y operaciones que existen en los datos históricos**. Esa separación permite pasar de Ganamos + MultiPanel a Ganamos + Apostamos sin borrar ni falsear lo ocurrido en MultiPanel.
