# tri-photos
Tri des photos et propositions de suppressions si doublon entre 80-100%, ne supprime pas directement

Notes et limites
Doublons : le pHash sur image 32 × 32 (étirée, sans conservation du ratio) détecte bien les redimensionnements, recompressions et légères retouches de couleur. Il rate en revanche les rotations, miroirs et recadrages importants. Les groupes sont formés par chaînage : si A ressemble à B et B à C, les trois sont groupés, même si A et C diffèrent davantage.
Dates : l'EXIF DateTimeOriginal n'est lu que pour les JPEG. Les HEIC et les fichiers sans EXIF utilisent la date de modification, qui peut correspondre à la date de copie sur iOS. L'app l'indique pour chaque photo.
Orientation EXIF : elle est appliquée par le navigateur lors du dessin de l'image (Safari iOS 13.4 et plus). Sur un navigateur plus ancien, les miniatures et les hashs peuvent être tournés.
HEIC : Safari décode le HEIC dans une balise <img>. Si ce n'est pas le cas, la photo est signalée avec un message explicite et ignorée.
Téléchargements : iOS peut demander une confirmation pour chaque fichier, et bloquer les téléchargements lancés en série. Les boutons individuels sont la méthode fiable. L'option ZIP n'est pas incluse.
Mémoire : les photos sont lues une par une, avec une copie de travail de 512 px et des miniatures de 160 px. Seules les références aux fichiers et les miniatures restent en mémoire, jusqu'à « Tout réinitialiser ».
Suppression : cette page ne peut pas supprimer de photos. Elle produit une liste (CSV et écran) que vous supprimez vous-même dans l'app Photos.
