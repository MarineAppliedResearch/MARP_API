'use strict';

/**
 * Species lists of their own for the Hawaii 2021 and BVI 2021 surveys (#393).
 *
 * Both files number their species with codes of their own (59 Yellow Tang, 15 Acropora sp.)
 * rather than MARP's, and the same code means something else on MARP's California lists -- so
 * each region gets its own lists, as the Gulf has GULF_Fish and GULF_Inverts (decided
 * 2026-12-16). A session whose type names a list reads against it, so the loader types these
 * surveys' sessions HAWAII_Fish, BVI_Inverts and so on, and nothing else needs to know them.
 *
 * Each list is what its survey recorded, under the file's codes and names. Hawaii's code 3 is
 * written two ways for one animal (Culcita); the commoner, "Cushion star", is the entry. Habitat
 * classes carry no code in the files and are numbered from 1 within their list. The entries are
 * active, so an observation on these lists can be corrected in the Mosaic.
 *
 * A code already taken on a list by another name stops the migration rather than guessing.
 * `down` removes only rows no observation uses.
 *
 * @fileoverview Migration adding the Hawaii and BVI species lists.
 * @module migrations/hawaii-and-bvi-species-lists
 */

const SPECIES = [
    { list: 'HAWAII_Fish', taxserial: 1, comname: 'UI angelfish', species: 'Unidentified Pomacanthidae', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 2, comname: 'UI barracuda', species: 'Unidentified Sphyraenidae', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 4, comname: 'UI blennie', species: 'Unidentified Blenniidae', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 7, comname: 'UI boxfish', species: 'Unidentified Ostraciidae', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 8, comname: 'UI butterflyfish', species: 'Unidentified Chaetodontidae', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 9, comname: 'UI cardinalfish', species: 'Unidentified Apogonidae', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 12, comname: 'UI damselfish', species: 'Unidentified Pomacentridae', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 13, comname: 'UI dartfish or wormfish', species: 'Unidentified Ptereleotridae or Microdesmidae', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 14, comname: 'UI dragonet or Triplefin', species: 'Unidentified Callionymidae or Tripterygiidae', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 15, comname: 'UI eel', species: 'Unidentified Muraenidae or Congridae or Ophichthidae', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 18, comname: 'UI flatfish', species: 'Unidentified Bothidae or Samaridae or Soleidae', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 20, comname: 'UI goatfish', species: 'Unidentified Mullidae', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 21, comname: 'UI grouper or anthias', species: 'Unidentified Serranidae', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 23, comname: 'UI Hawkfish', species: 'Unidentified Cirrhitidae', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 26, comname: 'UI small benthic fish', species: 'Unidentified small benthic fish', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 29, comname: 'UI Jack', species: 'Unidentified Carangidae', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 31, comname: 'UI lizardfish', species: 'Unidentified Synodontidae', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 33, comname: 'UI schooling pelagic fish', species: 'Unidentified schooling pelagic fish', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 34, comname: 'Moorish Idol', species: 'Zanculus conuts', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 39, comname: 'UI parrotfish', species: 'Unidentified Scaridae', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 41, comname: 'UI porcupinefish', species: 'Unidentified Diodontidae', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 42, comname: 'UI pufferfish', species: 'Unidentified Tetraodontidae', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 49, comname: 'UI snapper or emperor', species: 'Unidentified Lutjanidae or Lethrinidae', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 50, comname: 'UI squirrelfish or soldierfish', species: 'Unidentified Holocentridae', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 52, comname: 'UI surgeonfish or unicornfish', species: 'Unidentified Acanthuridae', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 55, comname: 'UI triggerfish', species: 'Unidentified Balistidae', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 56, comname: 'UI trumpetfish or cornetfish', species: 'Unidentified Aulostomidae or Fistulariidae', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 57, comname: 'UI Wrasse', species: 'Unidentified Labridae', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 58, comname: 'Bluestripe Snapper', species: 'Lutjanus kasmira', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 59, comname: 'Yellow Tang', species: 'Zebrasoma flavescens', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 60, comname: 'Hawaiian Dascyllus', species: 'Dascyllus albisella', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 61, comname: 'Goldring surgeonfish', species: 'Ctenochaetus strigosus', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 62, comname: 'Blue Goatfish', species: 'Parupeneus cyclostomus', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 64, comname: 'Manybar Goatfish', species: 'Parupenneus multifasciatus', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 66, comname: 'OrangebandSurgeonfish', species: 'Acanthurus olivaceus', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 67, comname: 'Racoon Butterflyfish', species: 'Chaetodon lunula', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 68, comname: 'Common Longnose Butterflyfish', species: 'Forcipiger flavissimus', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 69, comname: 'Black Triggerfish', species: 'Melichthys niger', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 70, comname: 'Crowned Toby', species: 'Canthigaster coronata', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 71, comname: 'Flagtail Tilefish', species: 'Malacanthus brevirostris', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 72, comname: 'Hawaiian Cleaner Wrasse', species: 'Labroides phthirophagus', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 73, comname: 'Hawaiian Hogfish', species: 'Bodianus albotaeniatus', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 74, comname: 'Pinktail Triggerfish', species: 'Melichthys vidua', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 75, comname: 'Milletseed Butterflyfish', species: 'Chaetodon miliaris', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 76, comname: 'Ornate Butterflyfish', species: 'Chaetodon ornatissimus', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 77, comname: 'Yellowfin Goatfish', species: 'Mulloidichthys vanicolensis', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 78, comname: 'Multiband Butterflyfish', species: 'Chaetodon multicinctus', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 79, comname: 'Shy Filefish', species: 'Cantherhines verecundus', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 80, comname: 'Bluespotted Cornetfish', species: 'Fistularia commersonii', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 81, comname: 'Bird Wrasse', species: 'Gomphosus varius', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 82, comname: 'Teardrop Butterflyfish', species: 'Chaetodon unimaculatus', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 83, comname: 'Bullethead Parrotfish', species: 'Chlorurus spilurus', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 84, comname: 'Ringtail Wrasse', species: 'Oxycheilinus unifasciatus', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 85, comname: 'Lei Triggerfish', species: 'Sufflamen bursa', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 86, comname: 'Potter\'s Angelfish', species: 'Centropyge potteri', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 87, comname: 'Big Longnose Butterflyfish', species: 'Forcipiger longirostris', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 88, comname: 'Peacock Grouper', species: 'Cephalopholis argus', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 89, comname: 'Chocolate Dip Chromis', species: 'Chromis hanui', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 90, comname: 'Orangespine Unicornfish', species: 'Naso lituratus', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 91, comname: 'Square-spot Goatfish', species: 'Mulloidichthys flavolineatus', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 92, comname: 'Oval Butterflyfish', species: 'Chaetodon lunulatus', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 93, comname: 'Saddle Wrasse', species: 'Thalassoma duperrey', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 94, comname: 'Hawaiian Whitespotted Toby', species: 'Canthigaster jactator', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 95, comname: 'Bluespine Unicornfish', species: 'Naso unicornis', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 96, comname: 'Arc-eye Hawkfish', species: 'Paracirrhites arcatus', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 97, comname: 'Bicolor Anthias', species: 'Pseudanthias bicolor', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 98, comname: 'Blacklip Butterflyfish', species: 'Chaetodon kleinii', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 99, comname: 'Blackside Hawkfish', species: 'Paracirrhites forsteri', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 100, comname: 'Blacktail Snapper', species: 'Lutjanus fulvus', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 101, comname: 'Coastal Manta Ray', species: 'Mobula alfredi', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 102, comname: 'Curious Wormfish', species: 'Gunnellichthys curiosus', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 103, comname: 'Eyestripe Surgeonfish', species: 'Acanthurus dussumieri', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 104, comname: 'Gilded Triggerfish', species: 'Xanthichthys auromarginatus', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 105, comname: 'Gray Reef Shark', species: 'Carcharhinus amblyrhynchos', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 106, comname: 'Indigo Dartfish', species: 'Ptereleotris heteroptera', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 108, comname: 'Longjaw Squirrelfish', species: 'Sargocentron spiniferum', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 110, comname: 'Old Woman Wrasse', species: 'Thalassoma ballieui', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 111, comname: 'Pennant Butterflyfish', species: 'Heniochus diphreutes', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 112, comname: 'Pyramid Butterflyfish', species: 'Hemitaurichthys polylepis', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 113, comname: 'Rockmover Wrasse', species: 'Novaculichthys taeniourus', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 114, comname: 'Sidespot Goatfish', species: 'Parupeneus pleurostigma', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 115, comname: 'Spiny Cowfish', species: 'Lactoria diaphana', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 116, comname: 'Spotted Boxfish', species: 'Ostracion meleagris', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 117, comname: 'Spotted Eagle Ray', species: 'Aetobatus ocellatus', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 118, comname: 'Spotted Puffer', species: 'Arothron meleagris', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 119, comname: 'Stripebelly Puffer', species: 'Arothron hispidus', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 120, comname: 'Threadfin Butterflyfish', species: 'Chaetodon auriga', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 121, comname: 'Threespot Chromis', species: 'Chromis Verater', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 122, comname: 'Whitesaddle Goatfish', species: 'Parupeneus Porphyreus', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 123, comname: 'White-tail Chromis', species: 'Chromis leucura', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 124, comname: 'Yellowfin Surgeonfish', species: 'Acanthurus xanthopterus', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 125, comname: 'Yellowtail Coris', species: 'Coris gaimard', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 171746, comname: 'UI goby', species: 'Unidentified Gobiidae', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Fish', taxserial: 999999, comname: 'UI fish', species: 'Unidentified fish', type: 'fish', region: 'Hawaii' },
    { list: 'HAWAII_Inverts', taxserial: 1, comname: 'horned helmet', species: 'Cassis cornuta', type: 'invert', region: 'Hawaii' },
    { list: 'HAWAII_Inverts', taxserial: 2, comname: 'crown-of-thorns star', species: 'Acanthaster planci', type: 'invert', region: 'Hawaii' },
    { list: 'HAWAII_Inverts', taxserial: 3, comname: 'Cushion star', species: 'Culcita novaeguneae', type: 'invert', region: 'Hawaii' },
    { list: 'HAWAII_Inverts', taxserial: 4, comname: 'knobby star', species: 'Pentaceraster cumingi', type: 'invert', region: 'Hawaii' },
    { list: 'HAWAII_Inverts', taxserial: 7, comname: 'UI cucumber', species: 'Unidentified Holothuroidea', type: 'invert', region: 'Hawaii' },
    { list: 'HAWAII_Inverts', taxserial: 8, comname: 'UI cone snail', species: 'Unidentified conidae', type: 'invert', region: 'Hawaii' },
    { list: 'HAWAII_Inverts', taxserial: 9, comname: 'Hawaiian Spiky Sea Cucumber', species: 'Stichopus sp.', type: 'invert', region: 'Hawaii' },
    { list: 'HAWAII_Inverts', taxserial: 10, comname: 'Black Sea Cucumber', species: 'Holothurai atra', type: 'invert', region: 'Hawaii' },
    { list: 'HAWAII_Inverts', taxserial: 11, comname: 'Rough-spined urchin', species: 'Chondrocidaris gigantea', type: 'invert', region: 'Hawaii' },
    { list: 'HAWAII_Inverts', taxserial: 12, comname: 'Blue-spotted urchin', species: 'Astropyga radiata', type: 'invert', region: 'Hawaii' },
    { list: 'HAWAII_Inverts', taxserial: 13, comname: 'Long-spined urchin', species: 'Diadema paucispinum', type: 'invert', region: 'Hawaii' },
    { list: 'HAWAII_Inverts', taxserial: 14, comname: 'Banded urchin', species: 'Echinothrix calamaris', type: 'invert', region: 'Hawaii' },
    { list: 'HAWAII_Inverts', taxserial: 15, comname: 'Pebble Collector urchin', species: 'Pseudobletia indiana', type: 'invert', region: 'Hawaii' },
    { list: 'HAWAII_Inverts', taxserial: 16, comname: 'Conspicuous Sea Cucumber', species: 'Opheodesoma spectabilis', type: 'invert', region: 'Hawaii' },
    { list: 'HAWAII_Inverts', taxserial: 17, comname: 'Green Linckia', species: 'Linckia guildingi', type: 'invert', region: 'Hawaii' },
    { list: 'HAWAII_Inverts', taxserial: 18, comname: 'Hawaiian Spiny Lobster', species: 'Panulirus marginatus', type: 'invert', region: 'Hawaii' },
    { list: 'HAWAII_Inverts', taxserial: 19, comname: 'Black-spotted Sea Cucumber', species: 'Holothuria dofleinii', type: 'invert', region: 'Hawaii' },
    { list: 'HAWAII_Inverts', taxserial: 20, comname: 'Paradoxical Sea Cucumber', species: 'Bohadschia paradoxa', type: 'invert', region: 'Hawaii' },
    { list: 'HAWAII_Inverts', taxserial: 21, comname: 'Ridgeback Slipper Lobster', species: 'Scyllarides haanii', type: 'invert', region: 'Hawaii' },
    { list: 'HAWAII_Inverts', taxserial: 22, comname: 'Toenail star', species: 'Asterodiscides tuberculosus', type: 'invert', region: 'Hawaii' },
    { list: 'HAWAII_Inverts', taxserial: 81, comname: 'UI anemone', species: 'Unidentified Actiniaria', type: 'invert', region: 'Hawaii' },
    { list: 'HAWAII_Inverts', taxserial: 97, comname: 'UI sea star', species: 'Unidentified Asteroidea', type: 'invert', region: 'Hawaii' },
    { list: 'HAWAII_Inverts', taxserial: 51942, comname: 'UI black coral', species: 'Unidentified Antipathes sp.', type: 'invert', region: 'Hawaii' },
    { list: 'HAWAII_Inverts', taxserial: 78156, comname: 'UI nudibranch', species: 'Unidentified Nudibranchia', type: 'invert', region: 'Hawaii' },
    { list: 'HAWAII_Inverts', taxserial: 82590, comname: 'UI octopus', species: 'Unidentified Octopodidae', type: 'invert', region: 'Hawaii' },
    { list: 'HAWAII_Inverts', taxserial: 157821, comname: 'UI urchin', species: 'Unidentified Echinoidea', type: 'invert', region: 'Hawaii' },
    { list: 'HAWAII_Habitat', taxserial: 1, comname: 'Seahorse', region: 'Hawaii' },
    { list: 'HAWAII_Habitat', taxserial: 2, comname: 'Sand', region: 'Hawaii' },
    { list: 'HAWAII_Habitat', taxserial: 3, comname: 'Red algae', region: 'Hawaii' },
    { list: 'HAWAII_Habitat', taxserial: 4, comname: 'Small Coral', region: 'Hawaii' },
    { list: 'HAWAII_Habitat', taxserial: 5, comname: 'Coral Rubble', region: 'Hawaii' },
    { list: 'HAWAII_Habitat', taxserial: 6, comname: 'Rock', region: 'Hawaii' },
    { list: 'HAWAII_Habitat', taxserial: 7, comname: 'Live Coral', region: 'Hawaii' },
    { list: 'HAWAII_Habitat', taxserial: 8, comname: 'Dead Coral', region: 'Hawaii' },
    { list: 'HAWAII_Habitat', taxserial: 9, comname: 'Off Transect', region: 'Hawaii' },
    { list: 'HAWAII_Habitat', taxserial: 10, comname: 'Green algae', region: 'Hawaii' },
    { list: 'BVI_Inverts', taxserial: 11, comname: 'Pillar coral', species: 'Dendrogyra cylindrus', type: 'invert', region: 'BVI' },
    { list: 'BVI_Inverts', taxserial: 12, comname: 'Brain coral', species: 'Unidentified Scleractinia (brain)', type: 'invert', region: 'BVI' },
    { list: 'BVI_Inverts', taxserial: 13, comname: 'Star coral', species: 'Unidentified Scleractinia (star)', type: 'invert', region: 'BVI' },
    { list: 'BVI_Inverts', taxserial: 14, comname: 'Porites sp.', species: 'Unidentified Porites species', type: 'invert', region: 'BVI' },
    { list: 'BVI_Inverts', taxserial: 15, comname: 'Acropora sp.', species: 'Unidentified Acropora species', type: 'invert', region: 'BVI' },
    { list: 'BVI_Habitat', taxserial: 1, comname: 'Live Coral', region: 'BVI' },
    { list: 'BVI_Habitat', taxserial: 2, comname: 'Coral Rubble', region: 'BVI' },
    { list: 'BVI_Habitat', taxserial: 3, comname: 'Sand', region: 'BVI' },
    { list: 'BVI_Habitat', taxserial: 4, comname: 'Green algae', region: 'BVI' },
    { list: 'BVI_Habitat', taxserial: 5, comname: 'Off Transect', region: 'BVI' },
    { list: 'BVI_Habitat', taxserial: 6, comname: 'Red algae', region: 'BVI' },
    { list: 'BVI_Habitat', taxserial: 7, comname: 'Dead Coral', region: 'BVI' },
    { list: 'BVI_Habitat', taxserial: 8, comname: 'Rock', region: 'BVI' },
];

module.exports = {
    async up(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            for (const s of SPECIES) {
                const [[had]] = await sequelize.query(
                    'SELECT comname FROM species WHERE species_list = :list AND taxserial = :taxserial',
                    { transaction, replacements: s });
                if (had) {
                    // Already there under this name (a re-run, or added by hand): nothing to do.
                    if (had.comname?.toLowerCase() === s.comname.toLowerCase()) continue;
                    throw new Error(`${s.list} ${s.taxserial} is already "${had.comname}", not "${s.comname}"`);
                }
                await sequelize.query(
                    `INSERT INTO species (taxserial, species_list, comname, gui_display_name, species, taxonomic_level,
                                          report_group, observation_type, region, is_active, created_at, updated_at)
                     VALUES (:taxserial, :list, :comname, :comname, :species, :level, :group, :type, :region, true, NOW(), NOW())`,
                    { transaction, replacements: { species: null, level: null, group: null, type: null, region: null, ...s } });
            }
        });
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            for (const s of SPECIES) {
                await sequelize.query(
                    `DELETE FROM species sp WHERE sp.species_list = :list AND sp.taxserial = :taxserial
                        AND NOT EXISTS (SELECT 1 FROM observations o WHERE o.species_id = sp.id)`,
                    { transaction, replacements: s });
            }
        });
    },
};
