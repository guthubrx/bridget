// Échappement partagé par le formulaire du service et les vues du bureau.
export const esc=v=>String(v??'').replace(/[<>&"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c])
